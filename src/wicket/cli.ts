import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readGitDiffManifest } from "./diff.ts";
import { evaluateFloor } from "./floor.ts";
import {
  fetchGitHubChecksEvidence,
  fetchGitHubPullRequest,
  fetchGitHubReviewsAndPriors,
  isChecksWorkflowUntouched,
  publishGitHubClearanceCheck,
  serializePriorAttemptRecord,
  upsertGitHubPrComment,
  type StoredAttemptRecord,
} from "./github.ts";
import { evaluateGuard } from "./guard.ts";
import { createAnthropicJudge } from "./judges/anthropic.ts";
import { createClaudeCliJudge, createPiCliJudge } from "./judges/harness-cli.ts";
import { createHeuristicDemoJudge } from "./judges/heuristic-stub.ts";
import { createOpenAiCompatJudge } from "./judges/openai-compat.ts";
import { loadPolicyFromGitRef } from "./policy.ts";
import { evaluateRatchet, parseRatchetVerdict } from "./ratchet.ts";
import { formatMarkdownReceipt } from "./receipt.ts";
import { routeCandidate } from "./router.ts";
import { buildContextSlice } from "./slicer.ts";
import type {
  ChecksEvidence,
  ConfiguredJudge,
  HumanApproval,
  RatchetVerdict,
} from "./types.ts";

/**
 * Parse comma-separated model specs strictly from trusted built-in adapter providers
 * (rejects arbitrary PR-supplied shell/command paths; binds provider/model provenance in the runner):
 *   - "anthropic[:model]"         -> Anthropic Messages API (WIF OIDC Bearer or ANTHROPIC_API_KEY, default `claude-sonnet-5-5`)
 *   - "deepseek[:model]"          -> DeepSeek API (`DEEPSEEK_API_KEY`, default `deepseek-chat`)
 *   - "openai[:model]"            -> OpenAI-compatible Chat Completions (`OPENAI_API_KEY`, default `gpt-6.1-terra`)
 *   - "claude-cli[:model]"        -> Local Claude Code CLI (`claude -p`, existing login, zero tools, tmpdir)
 *   - "pi-cli[:model]"            -> Local `pi` CLI (`pi -p`, existing login, zero tools, tmpdir)
 *   - "ollama[:model]"            -> Local Ollama (`http://localhost:11434/v1`)
 *   - "offline" (or "local")      -> Deterministic offline heuristic (`wicket-offline/heuristic-v1`)
 */
export function resolveConfiguredJudges(specString: string): ConfiguredJudge[] {
  const specs = specString
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return specs.map((spec) => {
    if (spec === "offline" || spec === "offline-demo" || spec === "local" || spec === "stub") {
      return createHeuristicDemoJudge("heuristic-v1");
    }
    if (spec.startsWith("claude-cli")) {
      const [, rawModel] = spec.split(":", 2);
      return createClaudeCliJudge({ model: rawModel || "claude-opus-5-5" });
    }
    if (spec.startsWith("pi-cli")) {
      const [, rawModel] = spec.split(":", 2);
      return createPiCliJudge({ model: rawModel || "openai-codex/gpt-6.1-terra" });
    }
    if (spec.startsWith("deepseek")) {
      const [, rawModel] = spec.split(":", 2);
      const model = rawModel || process.env.DEEPSEEK_MODEL || "deepseek-chat";
      return createOpenAiCompatJudge({
        apiKey: process.env.DEEPSEEK_API_KEY ?? "",
        baseUrl: process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com/v1",
        model,
        providerName: "deepseek",
      });
    }
    if (spec.startsWith("anthropic")) {
      const [, rawModel] = spec.split(":", 2);
      const model = rawModel || process.env.ANTHROPIC_MODEL || "claude-opus-5-5";
      return createAnthropicJudge({ model });
    }
    if (spec.startsWith("openai")) {
      const [, rawModel] = spec.split(":", 2);
      const model = rawModel || process.env.OPENAI_MODEL || "gpt-6.1-terra";
      return createOpenAiCompatJudge({ model, providerName: "openai" });
    }
    if (spec.startsWith("ollama")) {
      const [, rawModel] = spec.split(":", 2);
      const model = rawModel || "qwen2.5-coder:7b";
      return createOpenAiCompatJudge({
        baseUrl: process.env.OLLAMA_BASE_URL ?? "http://localhost:11434/v1",
        model,
        providerName: "ollama",
      });
    }
    throw new Error(`Unknown Wicket judge spec: ${spec}`);
  });
}

/**
 * Execute `npm run typecheck && npm test` inside an immutable detached `git worktree` checked out
 * at exact `candidateSha`, never trusting dirty or uncommitted files in the caller's working directory.
 */
function runCandidateChecksInCleanWorktree(
  repoDir: string,
  candidateSha: string
): "success" | "failure" {
  const scratchRoot = mkdtempSync(join(tmpdir(), "wicket-check-wt-"));
  const wtDir = join(scratchRoot, "wt");
  try {
    execFileSync("git", ["worktree", "add", "--detach", "--quiet", wtDir, candidateSha], {
      cwd: repoDir,
      stdio: "ignore",
    });
    const hostNodeModules = join(repoDir, "node_modules");
    const wtNodeModules = join(wtDir, "node_modules");
    if (existsSync(hostNodeModules) && !existsSync(wtNodeModules)) {
      symlinkSync(hostNodeModules, wtNodeModules, "dir");
    } else if (!existsSync(wtNodeModules)) {
      execFileSync("npm", ["ci"], { cwd: wtDir, stdio: "ignore" });
    }
    execFileSync("npm", ["run", "typecheck"], { cwd: wtDir, stdio: "ignore" });
    execFileSync("npm", ["run", "test:app"], { cwd: wtDir, stdio: "ignore" });
    return "success";
  } catch {
    return "failure";
  } finally {
    try {
      execFileSync("git", ["worktree", "remove", "--force", wtDir], {
        cwd: repoDir,
        stdio: "ignore",
      });
    } catch {
      // fallback rmSync below
    }
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: "string", default: process.cwd() },
      base: { type: "string", default: "HEAD~1" },
      head: { type: "string", default: "HEAD" },
      "expected-head-sha": { type: "string" },
      merge: { type: "string" },
      pr: { type: "string" },
      "pr-title": { type: "string" },
      "pr-body": { type: "string" },
      checks: { type: "string" },
      "tested-sha": { type: "string" },
      "trusted-workflow": { type: "boolean", default: false },
      models: { type: "string", default: process.env.WICKET_MODELS ?? "" },
      "ratchet-b64": { type: "string" },
      "judge-result": { type: "string" },
      "publish-github-check": { type: "boolean", default: false },
      "comment-pr": { type: "boolean", default: false },
      "github-repo": { type: "string", default: process.env.GITHUB_REPOSITORY ?? "" },
      "github-run-id": { type: "string", default: process.env.GITHUB_RUN_ID ?? "" },
      "marker-digest-file": { type: "string" },
      "summary-file": { type: "string" },
      format: { type: "string", default: "json" },
    },
  });

  const subcommand = positionals[0] ?? "check";
  const repoDir = resolve(values.repo);

  let baseRef = values.base;
  let headRef = values.head;
  let mergeRef = values.merge;
  let prTitle = values["pr-title"];
  let prBody = values["pr-body"];
  let githubPrMeta: Awaited<ReturnType<typeof fetchGitHubPullRequest>> | undefined;

  if (values.pr) {
    const token = process.env.GITHUB_TOKEN ?? "";
    if (!token || !values["github-repo"]) {
      throw new Error("--pr requires GITHUB_TOKEN and --github-repo / GITHUB_REPOSITORY");
    }
    githubPrMeta = await fetchGitHubPullRequest({
      repo: values["github-repo"],
      prNumber: Number(values.pr),
      token,
    });
    baseRef = githubPrMeta.baseSha;
    headRef = githubPrMeta.headSha;
    if (!mergeRef && githubPrMeta.mergeCommitSha) {
      mergeRef = githubPrMeta.mergeCommitSha;
    }
    prTitle = prTitle ?? githubPrMeta.title;
    prBody = prBody ?? githubPrMeta.body;
  }

  const manifest = readGitDiffManifest({
    repoDir,
    baseSha: baseRef,
    headSha: headRef,
    mergeCommitSha: mergeRef,
    prTitle,
    prBody,
  });

  if (values["expected-head-sha"] && manifest.headSha !== values["expected-head-sha"].trim()) {
    throw new Error(
      `Stale head_sha: expected ${values["expected-head-sha"].trim()}, but PR head is now ${manifest.headSha}`
    );
  }

  // Load policy strictly from immutable baseSha in git, never from uncommitted working-tree files!
  const policy = loadPolicyFromGitRef(repoDir, manifest.baseSha);
  const guard = evaluateGuard(manifest, policy);
  const floor = evaluateFloor(manifest, guard, policy);
  const workflowUntouched = isChecksWorkflowUntouched(manifest);

  const envelope = {
    baseSha: manifest.baseSha,
    headSha: manifest.headSha,
    mergeCommitSha: manifest.mergeCommitSha,
    policyDigest: policy.policyDigest,
    baseTier: floor.baseTier,
  };

  if (subcommand === "policy") {
    process.stdout.write(
      JSON.stringify(
        {
          ...envelope,
          guardTier: guard.guardTier,
          floorTier: floor.floorTier,
          workflowUntouched,
          isSameRepo: githubPrMeta?.isSameRepo ?? true,
        },
        null,
        2
      ) + "\n"
    );
    return;
  }

  if (subcommand === "judge") {
    const slice = buildContextSlice(manifest, policy);
    const judges = resolveConfiguredJudges(values.models);
    const ratchetVerdict = await evaluateRatchet({
      input: {
        policyDigest: policy.policyDigest,
        baseTier: floor.baseTier,
        manifest,
        slice,
        allowedConventionIds: policy.conventions.map((c) => c.id),
        conventions: policy.conventions,
        testObligations: policy.testObligations,
      },
      policy,
      judges,
    });
    process.stdout.write(JSON.stringify(ratchetVerdict) + "\n");
    return;
  }

  let checks: ChecksEvidence;
  let reviews: HumanApproval[] = [];
  let priorAttempts: StoredAttemptRecord[] = [];

  if (subcommand === "check") {
    const conclusion = runCandidateChecksInCleanWorktree(repoDir, manifest.mergeCommitSha);
    checks = {
      workflowShaTrusted: workflowUntouched,
      conclusion,
      testedSha: manifest.mergeCommitSha,
      testedBaseSha: manifest.baseSha,
      testedHeadSha: manifest.headSha,
    };
  } else if (githubPrMeta && values.checks === undefined) {
    const token = process.env.GITHUB_TOKEN ?? "";
    checks = await fetchGitHubChecksEvidence({
      repo: values["github-repo"],
      baseSha: manifest.baseSha,
      headSha: manifest.headSha,
      expectedMergeSha: manifest.mergeCommitSha,
      workflowUntouched,
      token,
    });
    const history = await fetchGitHubReviewsAndPriors({
      repo: values["github-repo"],
      prNumber: githubPrMeta.number,
      headSha: manifest.headSha,
      authorLogin: githubPrMeta.authorLogin,
      policy,
      token,
    });
    reviews = history.reviews;
    priorAttempts = history.priorAttempts;
  } else {
    const rawConclusion = values.checks ?? "missing";
    const conclusion: ChecksEvidence["conclusion"] =
      rawConclusion === "success" ||
      rawConclusion === "failure" ||
      rawConclusion === "cancelled" ||
      rawConclusion === "skipped"
        ? rawConclusion
        : "missing";
    checks = {
      workflowShaTrusted: Boolean(values["trusted-workflow"]) && workflowUntouched,
      conclusion,
      testedSha: values["tested-sha"] ?? "",
      testedBaseSha: manifest.baseSha,
      testedHeadSha: manifest.headSha,
    };
  }

  let preEvaluatedRatchet: RatchetVerdict | undefined;
  let judges: ConfiguredJudge[] = [];

  if (subcommand === "publish" || values["ratchet-b64"] !== undefined || values["judge-result"] !== undefined) {
    if (floor.baseTier === "high") {
      preEvaluatedRatchet = {
        status: "skipped_already_high",
        llmTier: null,
        modelsRun: [],
        citedConventionIds: [],
        testBloat: false,
        humanChecks: [],
        reasons: [],
        ...envelope,
      };
    } else if (values["judge-result"] === "skipped" && !values["ratchet-b64"]) {
      const cached = priorAttempts.find(
        (p) =>
          p.baseSha === manifest.baseSha &&
          p.headSha === manifest.headSha &&
          p.mergeCommitSha === manifest.mergeCommitSha &&
          p.policyDigest === policy.policyDigest &&
          p.ratchetVerdict?.status === "evaluated"
      )?.ratchetVerdict;

      preEvaluatedRatchet = cached ?? {
        status: "awaiting_dispatch",
        llmTier: null,
        modelsRun: [],
        citedConventionIds: [],
        testBloat: false,
        humanChecks: [],
        reasons: ["RATCHET_AWAITING_AUTHORIZED_DISPATCH"],
        ...envelope,
      };
    } else if (
      (values["judge-result"] !== undefined && values["judge-result"] !== "success") ||
      !values["ratchet-b64"]
    ) {
      preEvaluatedRatchet = {
        status: "failed_closed",
        llmTier: "high",
        modelsRun: [],
        citedConventionIds: [],
        testBloat: false,
        humanChecks: [],
        reasons: [`RATCHET_FAIL_CLOSED:judge_job_${values["judge-result"] ?? "missing_output"}`],
        ...envelope,
      };
    } else {
      try {
        const decoded = Buffer.from(values["ratchet-b64"], "base64").toString("utf8");
        preEvaluatedRatchet = parseRatchetVerdict(decoded);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        preEvaluatedRatchet = {
          status: "failed_closed",
          llmTier: "high",
          modelsRun: [],
          citedConventionIds: [],
          testBloat: false,
          humanChecks: [],
          reasons: [`RATCHET_FAIL_CLOSED:${msg.slice(0, 120)}`],
          ...envelope,
        };
      }
    }
  } else {
    const modelSpec = values.models || (subcommand === "preview" || subcommand === "route" ? "offline" : "");
    judges = resolveConfiguredJudges(modelSpec);
  }

  const receipt = await routeCandidate({
    manifest,
    policy,
    checks,
    judges,
    ratchetVerdict: preEvaluatedRatchet,
    priorAttempts,
    reviews,
  });

  const { markerDigest } = serializePriorAttemptRecord(receipt, preEvaluatedRatchet);
  if (values["marker-digest-file"]) {
    writeFileSync(values["marker-digest-file"], markerDigest, "utf8");
  }

  if (values["publish-github-check"]) {
    const token = process.env.GITHUB_TOKEN ?? "";
    if (!token || !values["github-repo"]) {
      throw new Error("--publish-github-check requires GITHUB_TOKEN and --github-repo");
    }
    await publishGitHubClearanceCheck({
      repo: values["github-repo"],
      headSha: manifest.headSha,
      runId: values["github-run-id"] || undefined,
      receipt,
      evaluatedRatchet: preEvaluatedRatchet,
      token,
    });
  }

  if (values["comment-pr"] && githubPrMeta) {
    const token = process.env.GITHUB_TOKEN ?? "";
    if (!token || !values["github-repo"]) {
      throw new Error("--comment-pr requires GITHUB_TOKEN and --github-repo");
    }
    await upsertGitHubPrComment({
      repo: values["github-repo"],
      prNumber: githubPrMeta.number,
      receipt,
      token,
    });
  }

  if (values["summary-file"]) {
    appendFileSync(values["summary-file"], formatMarkdownReceipt(receipt) + "\n", "utf8");
  }

  if (values.format === "markdown") {
    process.stdout.write(formatMarkdownReceipt(receipt) + "\n");
  } else {
    process.stdout.write(JSON.stringify(receipt, null, 2) + "\n");
  }

  if (
    subcommand !== "preview" &&
    subcommand !== "route" &&
    receipt.clearanceConclusion !== "success"
  ) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]).endsWith("/cli.ts")) {
  main().catch((err: unknown) => {
    process.stderr.write(String(err) + "\n");
    process.exit(1);
  });
}
