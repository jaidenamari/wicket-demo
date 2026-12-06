import { spawn } from "node:child_process";
import {
  isTier,
  maxTier,
  type AnyJudge,
  type ConfiguredJudge,
  type JudgeInput,
  type JudgeRunner,
  type JudgeVerdict,
  type PolicySet,
  type RatchetVerdict,
  type Tier,
} from "./types.ts";

function isStringArray(val: unknown, maxItems = 32, maxLen = 400): val is string[] {
  return (
    Array.isArray(val) &&
    val.length <= maxItems &&
    val.every((item) => typeof item === "string" && item.length <= maxLen)
  );
}

function escapePlainText(raw: string): string {
  return raw.replace(/[\r\n\t]+/g, " ").replace(/[<>]/g, "").trim().slice(0, 280);
}

/**
 * Validate raw JudgeVerdict (parsed JSON or object). Throws on any schema violation so callers fail closed to High.
 */
export function parseJudgeVerdict(raw: string | JudgeVerdict): JudgeVerdict {
  const obj: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
    throw new Error("Judge output must be a JSON object");
  }
  const rec = obj as Record<string, unknown>;
  if (typeof rec.provider !== "string" || rec.provider.trim().length === 0 || rec.provider.length > 80) {
    throw new Error("Invalid provider");
  }
  if (typeof rec.model !== "string" || rec.model.trim().length === 0 || rec.model.length > 120) {
    throw new Error("Invalid model");
  }
  if (!isTier(rec.convTier) || !isTier(rec.testTier) || !isTier(rec.blastTier)) {
    throw new Error("Invalid tier field in judge verdict");
  }
  if (typeof rec.testBloat !== "boolean") {
    throw new Error("Invalid testBloat boolean");
  }
  if (
    !isStringArray(rec.citedConventionIds) ||
    !isStringArray(rec.humanChecks, 10, 280) ||
    !isStringArray(rec.reasons, 16, 280)
  ) {
    throw new Error("Invalid array field in judge verdict");
  }

  return {
    provider: escapePlainText(rec.provider),
    model: escapePlainText(rec.model),
    convTier: rec.convTier,
    citedConventionIds: rec.citedConventionIds.map((s) => s.trim()),
    testTier: rec.testTier,
    testBloat: rec.testBloat,
    humanChecks: rec.humanChecks.map(escapePlainText).filter(Boolean),
    blastTier: rec.blastTier,
    reasons: rec.reasons.map(escapePlainText).filter(Boolean),
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Judge timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Create a stdin JSON -> stdout JSON JudgeRunner from a trusted base-policy command,
 * enforcing strict runtime timeout (SIGKILL) and stdout byte bounds.
 */
export function createCommandJudge(
  command: string,
  args: readonly string[] = [],
  timeoutMs = 30_000,
  maxStdoutBytes = 128_000
): JudgeRunner {
  return async (input: JudgeInput): Promise<string> => {
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
      let settled = false;
      let stdout = "";
      let stderr = "";
      let stdoutBytes = 0;

      const finish = (err: Error | null, result?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          try {
            child.kill("SIGKILL");
          } catch {
            // already exited
          }
          reject(err);
        } else {
          resolve(result ?? "");
        }
      };

      const timer = setTimeout(() => {
        finish(new Error(`Judge command timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > maxStdoutBytes) {
          finish(new Error(`Judge stdout exceeded ${maxStdoutBytes} bytes`));
          return;
        }
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length <= 32_000) stderr += chunk.toString("utf8");
      });
      child.on("error", (err) => finish(err));
      child.stdin.on("error", () => {
        // Ignore EPIPE if child exits early; close handler reports non-zero exit or empty stdout.
      });
      child.on("close", (code) => {
        if (code !== 0) {
          finish(new Error(`Judge command exited ${code}: ${stderr.slice(0, 200)}`));
        } else if (stdout.trim().length === 0) {
          finish(new Error("Judge command produced empty stdout"));
        } else {
          finish(null, stdout.trim());
        }
      });
      child.stdin.end(JSON.stringify(input));
    });
  };
}

function unwrapJudge(entry: AnyJudge): {
  boundProvider?: string;
  boundModel?: string;
  runner: JudgeRunner;
} {
  if (typeof entry === "function") {
    return { runner: entry };
  }
  return {
    boundProvider: entry.provider,
    boundModel: entry.model,
    runner: entry.run,
  };
}

/**
 * Stateless Monotone Ratchet: runs 1..N isolated judges when baseTier < High, binds runner-configured provider/model
 * provenance (never trusting self-reported model identity over runner config), enforces rule-ID grounding on
 * conventions, raises tier on mock/test bloat, and fails closed to High on any error, timeout, or schema violation.
 */
export async function evaluateRatchet(options: {
  input: JudgeInput;
  policy: PolicySet;
  judges: readonly AnyJudge[];
  timeoutMs?: number;
}): Promise<RatchetVerdict> {
  const { input, policy, judges, timeoutMs = 20_000 } = options;

  if (input.baseTier === "high") {
    return {
      status: "skipped_already_high",
      llmTier: null,
      modelsRun: [],
      citedConventionIds: [],
      testBloat: false,
      humanChecks: [],
      reasons: [],
    };
  }

  if (judges.length === 0) {
    return {
      status: "failed_closed",
      llmTier: "high",
      modelsRun: [],
      citedConventionIds: [],
      testBloat: false,
      humanChecks: [],
      reasons: ["RATCHET_NO_JUDGES_CONFIGURED"],
    };
  }

  const ruleMap = new Map(policy.conventions.map((c) => [c.id, c]));
  let combinedTier: Tier = "low";
  let failedClosed = false;
  let anyBloat = false;
  const modelsRun: string[] = [];
  const validConventionIds = new Set<string>();
  const humanChecks = new Set<string>();
  const reasons = new Set<string>();

  for (const judgeEntry of judges) {
    const { boundProvider, boundModel, runner } = unwrapJudge(judgeEntry);
    try {
      const rawOut = await withTimeout(Promise.resolve(runner(input)), timeoutMs);
      const parsed = parseJudgeVerdict(rawOut);
      // Runner-bound provenance overrides any self-reported provider/model string in model output!
      const provider = boundProvider ? escapePlainText(boundProvider) : parsed.provider;
      const model = boundModel ? escapePlainText(boundModel) : parsed.model;
      modelsRun.push(`${provider}/${model}`);

      // Rule-ID grounding: drop any convention ID not defined in policy/conventions.md.
      let anchoredConvTier: Tier = "low";
      const modelValidIds: string[] = [];
      for (const id of parsed.citedConventionIds) {
        const rule = ruleMap.get(id);
        if (rule) {
          validConventionIds.add(id);
          modelValidIds.push(id);
          anchoredConvTier = maxTier(anchoredConvTier, rule.tier);
        }
      }
      const effectiveConvTier =
        modelValidIds.length > 0 ? maxTier(parsed.convTier, anchoredConvTier) : "low";

      const bloatFloor: Tier = parsed.testBloat ? "medium" : "low";
      if (parsed.testBloat) {
        anyBloat = true;
        reasons.add("RATCHET_TEST_BLOAT_FLAGGED");
      }

      const modelTier = maxTier(effectiveConvTier, parsed.testTier, bloatFloor, parsed.blastTier);
      combinedTier = maxTier(combinedTier, modelTier);

      for (const check of parsed.humanChecks) humanChecks.add(check);
      for (const r of parsed.reasons) reasons.add(`[${provider}/${model}] ${r}`);
    } catch (err) {
      failedClosed = true;
      combinedTier = "high";
      const msg = err instanceof Error ? err.message : String(err);
      reasons.add(`RATCHET_FAIL_CLOSED:${msg.slice(0, 120)}`);
    }
  }

  return {
    status: failedClosed ? "failed_closed" : "evaluated",
    llmTier: combinedTier,
    modelsRun: modelsRun.sort(),
    citedConventionIds: Array.from(validConventionIds).sort(),
    testBloat: anyBloat,
    humanChecks: Array.from(humanChecks).sort(),
    reasons: Array.from(reasons).sort(),
  };
}
