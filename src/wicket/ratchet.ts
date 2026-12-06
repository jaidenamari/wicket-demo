import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { basename } from "node:path";
import { assertLosslessPromptManifest } from "./prompt.ts";
import {
  isTier,
  maxTier,
  type AnyJudge,
  type ConfiguredJudge,
  type JudgeInput,
  type JudgeRunOptions,
  type JudgeRunner,
  type JudgeVerdict,
  type PolicySet,
  type RatchetVerdict,
  type Tier,
} from "./types.ts";

const ALLOWED_VERDICT_KEYS = new Set([
  "provider",
  "model",
  "convTier",
  "citedConventionIds",
  "testTier",
  "testBloat",
  "humanChecks",
  "blastTier",
  "reasons",
]);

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
 * Terminate an isolated `detached: true` subprocess and its entire POSIX process group (`-pid`),
 * preventing shell-wrapper descendants from surviving a timeout or stdout-cap kill.
 */
export function killDetachedProcessTree(child: ChildProcess): void {
  if (child.pid !== undefined && child.pid > 0) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // Process group already exited or unsupported platform; fall back to direct child kill.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already exited.
  }
}

/**
 * Stream an HTTP Response body with a strict byte ceiling so a hostile or runaway upstream
 * cannot force unbounded memory buffering before JSON validation.
 */
export async function readBoundedResponseText(
  res: Response,
  maxBytes = 65_536,
  signal?: AbortSignal
): Promise<string> {
  const contentLength = res.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Judge HTTP response content-length ${declared} exceeded ${maxBytes} bytes`);
    }
  }

  if (!res.body) {
    return "";
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        throw new Error("Judge HTTP read aborted");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Judge HTTP response exceeded ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

/**
 * Validate raw JudgeVerdict (parsed JSON or object) with a closed key set and strict byte/length bounds.
 * Throws on any schema violation so callers fail closed to High.
 */
export function parseJudgeVerdict(raw: string | JudgeVerdict, maxRawBytes = 65_536): JudgeVerdict {
  if (typeof raw === "string" && Buffer.byteLength(raw, "utf8") > maxRawBytes) {
    throw new Error(`Judge verdict payload exceeded ${maxRawBytes} bytes`);
  }
  const obj: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
    throw new Error("Judge output must be a JSON object");
  }
  const rec = obj as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!ALLOWED_VERDICT_KEYS.has(key)) {
      throw new Error(`Unknown key in judge verdict: ${key}`);
    }
  }
  if (typeof rec.provider !== "string" || rec.provider.trim().length === 0 || rec.provider.length > 80) {
    throw new Error("Invalid provider");
  }
  if (typeof rec.model !== "string" || rec.model.trim().length === 0 || rec.model.length > 120) {
    throw new Error("Invalid model");
  }
  if (!isTier(rec.convTier)) {
    throw new Error(`Invalid convTier in judge verdict: ${String(rec.convTier).slice(0, 40)}`);
  }
  if (!isTier(rec.testTier)) {
    throw new Error(`Invalid testTier in judge verdict: ${String(rec.testTier).slice(0, 40)}`);
  }
  if (!isTier(rec.blastTier)) {
    throw new Error(`Invalid blastTier in judge verdict: ${String(rec.blastTier).slice(0, 40)}`);
  }
  if (typeof rec.testBloat !== "boolean") {
    throw new Error(`Invalid testBloat boolean: ${typeof rec.testBloat}`);
  }
  if (!Array.isArray(rec.citedConventionIds) || !rec.citedConventionIds.every((s) => typeof s === "string")) {
    throw new Error("Invalid citedConventionIds: expected string[]");
  }
  if (rec.citedConventionIds.length > 64 || rec.citedConventionIds.some((s) => s.length > 120)) {
    throw new Error(
      `citedConventionIds exceeded bounds (items=${rec.citedConventionIds.length}/64)`
    );
  }
  if (!Array.isArray(rec.humanChecks) || !rec.humanChecks.every((s) => typeof s === "string")) {
    throw new Error("Invalid humanChecks: expected string[]");
  }
  if (!Array.isArray(rec.reasons) || !rec.reasons.every((s) => typeof s === "string")) {
    throw new Error("Invalid reasons: expected string[]");
  }

  return {
    provider: escapePlainText(rec.provider),
    model: escapePlainText(rec.model),
    convTier: rec.convTier,
    citedConventionIds: rec.citedConventionIds.map((s) => s.trim()).filter(Boolean),
    testTier: rec.testTier,
    testBloat: rec.testBloat,
    humanChecks: rec.humanChecks.slice(0, 10).map(escapePlainText).filter(Boolean),
    blastTier: rec.blastTier,
    reasons: rec.reasons.slice(0, 16).map(escapePlainText).filter(Boolean),
  };
}

/**
 * Validate a serialized RatchetVerdict handed from the isolated judge job (or verified cache)
 * to the authoritative publisher, enforcing candidate/policy envelope fields and aggregate status consistency.
 */
export function parseRatchetVerdict(raw: string): RatchetVerdict {
  const obj: unknown = JSON.parse(raw);
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
    throw new Error("RatchetVerdict must be an object");
  }
  const rec = obj as Record<string, unknown>;
  if (
    rec.status !== "evaluated" &&
    rec.status !== "skipped_already_high" &&
    rec.status !== "awaiting_dispatch" &&
    rec.status !== "failed_closed"
  ) {
    throw new Error("Invalid RatchetVerdict status");
  }
  if (rec.llmTier !== null && !isTier(rec.llmTier)) {
    throw new Error("Invalid RatchetVerdict llmTier");
  }
  if (rec.status === "skipped_already_high" && rec.llmTier !== null) {
    throw new Error("skipped_already_high must have null llmTier");
  }
  if (rec.status === "awaiting_dispatch" && rec.llmTier !== null) {
    throw new Error("awaiting_dispatch must have null llmTier");
  }
  if (rec.status === "failed_closed" && rec.llmTier !== null && !isTier(rec.llmTier)) {
    throw new Error("failed_closed RatchetVerdict must have null or valid Tier llmTier");
  }
  if (rec.status === "evaluated" && !isTier(rec.llmTier)) {
    throw new Error("evaluated RatchetVerdict must have a valid Tier");
  }
  if (typeof rec.testBloat !== "boolean") {
    throw new Error("Invalid RatchetVerdict testBloat");
  }
  if (
    !isStringArray(rec.modelsRun, 16, 200) ||
    !isStringArray(rec.citedConventionIds, 32, 80) ||
    !isStringArray(rec.humanChecks, 20, 280) ||
    !isStringArray(rec.reasons, 64, 320)
  ) {
    throw new Error("Invalid array in RatchetVerdict");
  }
  if (
    typeof rec.baseSha !== "string" ||
    rec.baseSha.length === 0 ||
    typeof rec.headSha !== "string" ||
    rec.headSha.length === 0 ||
    typeof rec.mergeCommitSha !== "string" ||
    rec.mergeCommitSha.length === 0 ||
    typeof rec.policyDigest !== "string" ||
    rec.policyDigest.length === 0 ||
    !isTier(rec.baseTier)
  ) {
    throw new Error("RatchetVerdict missing candidate/policy envelope fields");
  }
  if (rec.status === "skipped_already_high" && rec.baseTier !== "high") {
    throw new Error("skipped_already_high invalid when baseTier !== 'high'");
  }
  if ((rec.status === "evaluated" || rec.status === "awaiting_dispatch") && rec.baseTier === "high") {
    throw new Error(`${rec.status} invalid when baseTier === 'high'`);
  }

  return {
    status: rec.status,
    llmTier: rec.llmTier,
    modelsRun: rec.modelsRun,
    citedConventionIds: rec.citedConventionIds,
    testBloat: rec.testBloat,
    humanChecks: rec.humanChecks,
    reasons: rec.reasons,
    baseSha: rec.baseSha,
    headSha: rec.headSha,
    mergeCommitSha: rec.mergeCommitSha,
    policyDigest: rec.policyDigest,
    baseTier: rec.baseTier,
  };
}

async function runWithAbortTimeout<T>(
  invoke: (signal: AbortSignal) => Promise<T> | T,
  timeoutMs: number
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => invoke(controller.signal)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`Judge timed out after ${timeoutMs}ms`);
          controller.abort(err);
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (!controller.signal.aborted) {
      controller.abort();
    }
  }
}

/**
 * Create a stdin JSON -> stdout JSON judge from a trusted base-policy command,
 * running in `tmpdir()` as a process-group leader (`detached: true`) so timeout/abort kills
 * the entire process tree (`-pid`), with stdout byte bounds and runner-bound identity.
 */
export function createCommandJudge(
  command: string,
  args: readonly string[] = [],
  timeoutMs = 30_000,
  maxStdoutBytes = 65_536,
  meta?: { provider?: string; model?: string; cwd?: string; env?: NodeJS.ProcessEnv }
): JudgeRunner & ConfiguredJudge {
  const boundProvider = meta?.provider ?? "stdio-command";
  const boundModel = meta?.model ?? (basename(command) || "subprocess");
  const spawnCwd = meta?.cwd ?? tmpdir();

  const runner: JudgeRunner = async (input: JudgeInput, options?: JudgeRunOptions): Promise<string> => {
    return await new Promise<string>((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(new Error("Judge command aborted before spawn"));
        return;
      }

      const child = spawn(command, args, {
        cwd: spawnCwd,
        env: meta?.env ?? process.env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let settled = false;
      let stdout = "";
      let stderr = "";
      let stdoutBytes = 0;

      const onAbort = () => {
        finish(new Error("Judge command cancelled via AbortSignal"));
      };
      options?.signal?.addEventListener("abort", onAbort, { once: true });

      const finish = (err: Error | null, result?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options?.signal?.removeEventListener("abort", onAbort);
        if (err) {
          killDetachedProcessTree(child);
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
      child.stdin.on("error", () => {});
      child.on("close", (code, signalName) => {
        if (signalName) {
          finish(new Error(`Judge command killed by ${signalName}`));
        } else if (code !== 0) {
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

  return Object.assign(runner, {
    provider: boundProvider,
    model: boundModel,
    run: runner,
  });
}

function unwrapJudge(entry: AnyJudge): {
  boundProvider: string;
  boundModel: string;
  runner: JudgeRunner;
} {
  if (
    (typeof entry === "object" || typeof entry === "function") &&
    entry !== null &&
    "provider" in entry &&
    "model" in entry &&
    "run" in entry &&
    typeof entry.provider === "string" &&
    typeof entry.model === "string" &&
    typeof entry.run === "function"
  ) {
    return {
      boundProvider: entry.provider,
      boundModel: entry.model,
      runner: entry.run,
    };
  }
  return {
    boundProvider: "custom-runner",
    boundModel: "unverified",
    runner: entry as JudgeRunner,
  };
}

/**
 * Stateless Monotone Ratchet: runs 1..N isolated judges sequentially when baseTier < High, verifies
 * lossless diff completeness before calling any judge, binds runner-configured provider/model provenance
 * and candidate/policy envelope, propagates process-group AbortSignal cancellation on timeout, enforces
 * rule-ID grounding on conventions, and fails closed to High on any error, timeout, or schema violation.
 */
export async function evaluateRatchet(options: {
  input: JudgeInput;
  policy: PolicySet;
  judges: readonly AnyJudge[];
  timeoutMs?: number;
}): Promise<RatchetVerdict> {
  const { input, policy, judges, timeoutMs = 20_000 } = options;
  const envelope = {
    baseSha: input.manifest.baseSha,
    headSha: input.manifest.headSha,
    mergeCommitSha: input.manifest.mergeCommitSha,
    policyDigest: input.policyDigest,
    baseTier: input.baseTier,
  };

  if (input.baseTier === "high") {
    return {
      status: "skipped_already_high",
      llmTier: null,
      modelsRun: [],
      citedConventionIds: [],
      testBloat: false,
      humanChecks: [],
      reasons: [],
      ...envelope,
    };
  }

  if (judges.length === 0) {
    return {
      status: "failed_closed",
      llmTier: null,
      modelsRun: [],
      citedConventionIds: [],
      testBloat: false,
      humanChecks: [],
      reasons: ["RATCHET_NO_JUDGES_CONFIGURED"],
      ...envelope,
    };
  }

  try {
    assertLosslessPromptManifest(input.manifest);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      status: "failed_closed",
      llmTier: null,
      modelsRun: [],
      citedConventionIds: [],
      testBloat: false,
      humanChecks: [],
      reasons: [`RATCHET_FAIL_CLOSED:${msg.slice(0, 120)}`],
      ...envelope,
    };
  }

  const ruleMap = new Map(policy.conventions.map((c) => [c.id, c]));
  let combinedTier: Tier = "low";
  let anyEvaluated = false;
  let failedClosed = false;
  let anyBloat = false;
  const modelsRun: string[] = [];
  const validConventionIds = new Set<string>();
  const humanChecks = new Set<string>();
  const reasons = new Set<string>();

  for (const judgeEntry of judges) {
    const { boundProvider, boundModel, runner } = unwrapJudge(judgeEntry);
    try {
      const rawOut = await runWithAbortTimeout(
        (signal) => runner(input, { signal }),
        timeoutMs
      );
      const parsed = parseJudgeVerdict(rawOut);
      const provider = escapePlainText(boundProvider);
      const model = escapePlainText(boundModel);
      modelsRun.push(`${provider}/${model}`);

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
      anyEvaluated = true;
      combinedTier = maxTier(combinedTier, modelTier);

      for (const check of parsed.humanChecks) humanChecks.add(check);
      for (const r of parsed.reasons) reasons.add(`[${provider}/${model}] ${r}`.slice(0, 300));
    } catch (err) {
      failedClosed = true;
      const msg = err instanceof Error ? err.message : String(err);
      reasons.add(`RATCHET_FAIL_CLOSED:${escapePlainText(msg).slice(0, 260)}`);
    }
  }

  return {
    status: failedClosed ? "failed_closed" : "evaluated",
    llmTier: anyEvaluated ? combinedTier : null,
    modelsRun: modelsRun.sort(),
    citedConventionIds: Array.from(validConventionIds).sort(),
    testBloat: anyBloat,
    humanChecks: Array.from(humanChecks).sort(),
    reasons: Array.from(reasons).sort(),
    ...envelope,
  };
}
