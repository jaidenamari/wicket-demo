import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import {
  JUDGE_VERDICT_JSON_SCHEMA,
  buildJudgeSystemPrompt,
  buildJudgeUserPayload,
} from "../prompt.ts";
import { killDetachedProcessTree } from "../ratchet.ts";
import type {
  ConfiguredJudge,
  JudgeInput,
  JudgeRunOptions,
  JudgeRunner,
  JudgeVerdict,
} from "../types.ts";

function runIsolatedHarnessProcess(options: {
  command: string;
  args: readonly string[];
  stdinText: string;
  timeoutMs: number;
  maxStdoutBytes: number;
  signal?: AbortSignal;
}): Promise<string> {
  const { command, args, stdinText, timeoutMs, maxStdoutBytes, signal } = options;

  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(`${command} judge aborted before spawn`));
      return;
    }

    // Spawn in OS tmpdir() as a detached process-group leader so timeouts kill the entire process tree.
    const child = spawn(command, args, {
      cwd: tmpdir(),
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let settled = false;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;

    const onAbort = () => {
      finish(new Error(`${command} judge cancelled via AbortSignal`));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (err: Error | null, result?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) {
        killDetachedProcessTree(child);
        reject(err);
      } else {
        resolve(result ?? "");
      }
    };

    const timer = setTimeout(() => {
      finish(new Error(`${command} judge timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > maxStdoutBytes) {
        finish(new Error(`${command} stdout exceeded ${maxStdoutBytes} bytes`));
        return;
      }
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length <= 32_000) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => finish(err));
    child.stdin.on("error", () => {});
    child.on("close", (code, sig) => {
      if (sig) {
        finish(new Error(`${command} killed by ${sig}`));
      } else if (code !== 0) {
        finish(new Error(`${command} exited ${code}: ${stderr.slice(0, 200)}`));
      } else if (stdout.trim().length === 0) {
        finish(new Error(`${command} returned empty stdout`));
      } else {
        finish(null, stdout.trim());
      }
    });

    child.stdin.end(stdinText);
  });
}

function extractVerdictObject(rawStdout: string): Record<string, unknown> {
  // Handle Claude Code's `--output-format json` envelope (`structured_output` or `result`) or direct JSON text.
  try {
    const outer = JSON.parse(rawStdout) as Record<string, unknown>;
    if (
      typeof outer.structured_output === "object" &&
      outer.structured_output !== null &&
      !Array.isArray(outer.structured_output)
    ) {
      return outer.structured_output as Record<string, unknown>;
    }
    if (typeof outer.result === "string") {
      const m = /\{[\s\S]*\}/.exec(outer.result);
      if (m) return JSON.parse(m[0]) as Record<string, unknown>;
    }
    if ("convTier" in outer && "blastTier" in outer) {
      return outer;
    }
  } catch {
    // Fall through to JSON object extraction when stdout includes plain text fences.
  }

  const match = /\{[\s\S]*\}/.exec(rawStdout);
  if (!match) {
    throw new Error("Harness output contained no JSON object");
  }
  return JSON.parse(match[0]) as Record<string, unknown>;
}

/**
 * Local Claude Code CLI judge (`claude -p`), using existing terminal login (no separate API key required).
 * Hardened: fresh stateless session (`--no-session-persistence`), all tools disabled (`--tools ""`),
 * MCP disabled (`--strict-mcp-config`), isolated `tmpdir()` working directory, and JSON Schema enforcement.
 */
export function createClaudeCliJudge(options?: {
  model?: string;
  command?: string;
  timeoutMs?: number;
  maxStdoutBytes?: number;
}): JudgeRunner & ConfiguredJudge {
  const model = options?.model || "claude-sonnet-5-5";
  const command = options?.command || "claude";
  const timeoutMs = options?.timeoutMs ?? 45_000;
  const maxStdoutBytes = options?.maxStdoutBytes ?? 65_536;

  const runner: JudgeRunner = async (
    input: JudgeInput,
    runOptions?: JudgeRunOptions
  ): Promise<JudgeVerdict> => {
    const systemPrompt = buildJudgeSystemPrompt(
      input.allowedConventionIds,
      input.conventions,
      input.testObligations
    );
    const userPayload = buildJudgeUserPayload(input);

    const raw = await runIsolatedHarnessProcess({
      command,
      args: [
        "-p",
        "--no-session-persistence",
        "--no-chrome",
        "--tools",
        "",
        "--strict-mcp-config",
        "--model",
        model,
        "--system-prompt",
        systemPrompt,
        "--output-format",
        "json",
        "--json-schema",
        JUDGE_VERDICT_JSON_SCHEMA,
      ],
      stdinText: userPayload,
      timeoutMs,
      maxStdoutBytes,
      signal: runOptions?.signal,
    });

    const parsed = extractVerdictObject(raw);
    return {
      ...(parsed as unknown as JudgeVerdict),
      provider: "claude-cli",
      model,
    };
  };

  return Object.assign(runner, {
    provider: "claude-cli",
    model,
    run: runner,
  });
}

/**
 * Local `pi` CLI judge (`pi -p`), using existing terminal provider login (e.g. `openai-codex/gpt-6.1-terra`
 * or `anthropic/claude-sonnet-5-5`) with zero tools, zero MCP, zero extensions, zero session persistence,
 * and `tmpdir()` working directory isolation.
 */
export function createPiCliJudge(options?: {
  model?: string;
  command?: string;
  timeoutMs?: number;
  maxStdoutBytes?: number;
}): JudgeRunner & ConfiguredJudge {
  const model = options?.model || "openai-codex/gpt-6.1-terra";
  const command = options?.command || "pi";
  const timeoutMs = options?.timeoutMs ?? 45_000;
  const maxStdoutBytes = options?.maxStdoutBytes ?? 65_536;

  const runner: JudgeRunner = async (
    input: JudgeInput,
    runOptions?: JudgeRunOptions
  ): Promise<JudgeVerdict> => {
    const systemPrompt = buildJudgeSystemPrompt(
      input.allowedConventionIds,
      input.conventions,
      input.testObligations
    );
    const userPayload = buildJudgeUserPayload(input);

    const raw = await runIsolatedHarnessProcess({
      command,
      args: [
        "-p",
        "--no-session",
        "--no-tools",
        "--no-mcp",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--no-approve",
        "--thinking",
        "low",
        "--model",
        model,
        "--system-prompt",
        systemPrompt,
      ],
      stdinText: userPayload,
      timeoutMs,
      maxStdoutBytes,
      signal: runOptions?.signal,
    });

    const parsed = extractVerdictObject(raw);
    return {
      ...(parsed as unknown as JudgeVerdict),
      provider: "pi-cli",
      model,
    };
  };

  return Object.assign(runner, {
    provider: "pi-cli",
    model,
    run: runner,
  });
}
