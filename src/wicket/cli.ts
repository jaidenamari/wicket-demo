import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { readGitDiffManifest } from "./diff.ts";
import { createAnthropicJudge } from "./judges/anthropic.ts";
import { createHeuristicDemoJudge } from "./judges/heuristic-stub.ts";
import { createOpenAiCompatJudge } from "./judges/openai-compat.ts";
import { loadPolicyFromDir } from "./policy.ts";
import { formatMarkdownReceipt } from "./receipt.ts";
import { routeCandidate } from "./router.ts";
import type { ChecksEvidence, ConfiguredJudge } from "./types.ts";

/**
 * Parse comma-separated model specs strictly from trusted built-in adapter providers
 * (rejects arbitrary PR-supplied shell/command paths; binds provider/model provenance in the runner):
 *   - "local" or "stub"           -> deterministic rule-backed judge
 *   - "anthropic[:model]"         -> Anthropic Messages adapter
 *   - "openai[:model]"            -> OpenAI-compatible Chat Completions adapter
 *   - "ollama[:model]"            -> Local Ollama (`http://localhost:11434/v1`)
 */
export function resolveConfiguredJudges(specString: string): ConfiguredJudge[] {
  const specs = specString
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return specs.map((spec) => {
    if (spec === "local" || spec === "stub") {
      return {
        provider: "wicket-local",
        model: "rule-backed-v1",
        run: createHeuristicDemoJudge("rule-backed-v1"),
      };
    }
    if (spec.startsWith("anthropic")) {
      const [, rawModel] = spec.split(":", 2);
      const model = rawModel || process.env.ANTHROPIC_MODEL || "claude-sonnet-4-5";
      return {
        provider: "anthropic",
        model,
        run: createAnthropicJudge({ model }),
      };
    }
    if (spec.startsWith("openai")) {
      const [, rawModel] = spec.split(":", 2);
      const model = rawModel || process.env.OPENAI_MODEL || "gpt-5-mini";
      return {
        provider: "openai",
        model,
        run: createOpenAiCompatJudge({ model, providerName: "openai" }),
      };
    }
    if (spec.startsWith("ollama")) {
      const [, rawModel] = spec.split(":", 2);
      const model = rawModel || "qwen2.5-coder:7b";
      return {
        provider: "ollama",
        model,
        run: createOpenAiCompatJudge({
          baseUrl: process.env.OLLAMA_BASE_URL ?? "http://localhost:11434/v1",
          model,
          providerName: "ollama",
        }),
      };
    }
    throw new Error(`Unknown Wicket judge spec: ${spec}`);
  });
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: "string", default: process.cwd() },
      base: { type: "string", default: "HEAD~1" },
      head: { type: "string", default: "HEAD" },
      merge: { type: "string" },
      checks: { type: "string", default: "success" },
      models: { type: "string", default: process.env.WICKET_MODELS ?? "local" },
      format: { type: "string", default: "json" },
    },
  });

  const subcommand = positionals[0] ?? "check";
  const repoDir = resolve(values.repo);
  const baseSha = execFileSync("git", ["rev-parse", values.base], {
    cwd: repoDir,
    encoding: "utf8",
  }).trim();
  const headSha = execFileSync("git", ["rev-parse", values.head], {
    cwd: repoDir,
    encoding: "utf8",
  }).trim();
  const mergeCommitSha = values.merge
    ? execFileSync("git", ["rev-parse", values.merge], { cwd: repoDir, encoding: "utf8" }).trim()
    : headSha;

  let checksConclusion: ChecksEvidence["conclusion"] =
    values.checks === "success" ? "success" : "failure";

  if (subcommand === "check") {
    try {
      execFileSync("npm", ["run", "typecheck"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("npm", ["test"], { cwd: repoDir, stdio: "ignore" });
      checksConclusion = "success";
    } catch {
      checksConclusion = "failure";
    }
  }

  const policy = loadPolicyFromDir(repoDir);
  const manifest = readGitDiffManifest({
    repoDir,
    baseSha,
    headSha,
    mergeCommitSha,
  });
  const judges = resolveConfiguredJudges(values.models);

  const receipt = await routeCandidate({
    manifest,
    policy,
    checks: {
      workflowShaTrusted: true,
      conclusion: checksConclusion,
    },
    judges,
  });

  if (values.format === "markdown") {
    process.stdout.write(formatMarkdownReceipt(receipt) + "\n");
  } else {
    process.stdout.write(JSON.stringify(receipt, null, 2) + "\n");
  }

  if (subcommand === "enforce" && receipt.clearanceConclusion !== "success") {
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]).endsWith("/cli.ts")) {
  main().catch((err: unknown) => {
    process.stderr.write(String(err) + "\n");
    process.exit(1);
  });
}
