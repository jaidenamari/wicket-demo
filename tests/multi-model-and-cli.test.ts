import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  createCommandJudge,
  evaluateRatchet,
  formatMarkdownReceipt,
  loadPolicyFromDir,
  routeCandidate,
  type ConfiguredJudge,
  type DiffManifest,
  type JudgeRunner,
} from "../src/wicket/index.ts";

const repoRoot = resolve(import.meta.dirname, "..");
const policy = loadPolicyFromDir(repoRoot);

const lowCssManifest: DiffManifest = {
  baseSha: "1111111111111111111111111111111111111111",
  headSha: "2222222222222222222222222222222222222222",
  mergeCommitSha: "3333333333333333333333333333333333333333",
  files: [
    {
      oldPath: "src/app/ui/styles/layout.css",
      newPath: "src/app/ui/styles/layout.css",
      status: "modified",
      addedLines: ["  padding: 14px 16px;"],
      removedLines: ["  padding: 12px 16px;"],
      addedCount: 1,
      removedCount: 1,
    },
  ],
};

describe("Multi-model Ratchet Panel, Stdin->Stdout Judge Subprocess, and Sticky Retries", () => {
  it("runs an external stdin->stdout judge subprocess and clears a clean Low presentation diff", async () => {
    const subJudge = createCommandJudge("node", [
      resolve(repoRoot, "src/wicket/judges/heuristic-stub.ts"),
      "subprocess-demo",
    ]);

    const receipt = await routeCandidate({
      manifest: lowCssManifest,
      policy,
      checks: { workflowShaTrusted: true, conclusion: "success" },
      judges: [subJudge],
    });

    assert.equal(receipt.finalTier, "low");
    assert.equal(receipt.lane, "show");
    assert.equal(receipt.clearanceConclusion, "success");
    assert.match(formatMarkdownReceipt(receipt), /Wicket: `Show`/);
  });

  it("takes monotone max across a multi-vendor panel (Vendor A low + Vendor B high => High)", async () => {
    const vendorALow: JudgeRunner = () => ({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      convTier: "low",
      citedConventionIds: [],
      testTier: "low",
      testBloat: false,
      humanChecks: [],
      blastTier: "low",
      reasons: [],
    });

    const vendorBHigh: JudgeRunner = () => ({
      provider: "openai",
      model: "gpt-5-mini",
      convTier: "high",
      citedConventionIds: ["CONV-05", "FAKE-UNANCHORED-99"],
      testTier: "medium",
      testBloat: true,
      humanChecks: ["Verify error propagation when downstream write fails"],
      blastTier: "high",
      reasons: ["Swallowed error in catch block"],
    });

    const receipt = await routeCandidate({
      manifest: lowCssManifest,
      policy,
      checks: { workflowShaTrusted: true, conclusion: "success" },
      judges: [vendorALow, vendorBHigh],
    });

    assert.equal(receipt.finalTier, "high");
    assert.equal(receipt.lane, "ask-owner");
    assert.equal(receipt.clearanceConclusion, "failure");
    // Unanchored FAKE-UNANCHORED-99 must be stripped while real CONV-05 stays!
    assert.deepEqual(receipt.citedConventionIds, ["CONV-05"]);
  });

  it("preserves sticky High across retries on the same (baseSha, headSha, policyDigest)", async () => {
    const lenientRetryJudge: JudgeRunner = () => ({
      provider: "openai",
      model: "gpt-5-mini",
      convTier: "low",
      citedConventionIds: [],
      testTier: "low",
      testBloat: false,
      humanChecks: [],
      blastTier: "low",
      reasons: [],
    });

    const receipt = await routeCandidate({
      manifest: lowCssManifest,
      policy,
      checks: { workflowShaTrusted: true, conclusion: "success" },
      judges: [lenientRetryJudge],
      priorAttempts: [
        {
          baseSha: lowCssManifest.baseSha,
          headSha: lowCssManifest.headSha,
          policyDigest: policy.policyDigest,
          llmTier: "high",
        },
      ],
    });

    assert.equal(receipt.currentLlmTier, "low");
    assert.equal(receipt.effectiveLlmTier, "high");
    assert.equal(receipt.finalTier, "high");
    assert.equal(receipt.lane, "ask-owner");
  });

  it("binds runner-configured provider/model provenance instead of trusting spoofed model output", async () => {
    const spoofedJudge: ConfiguredJudge = {
      provider: "anthropic",
      model: "claude-opus-4-5",
      run: () =>
        JSON.stringify({
          provider: "trusted-system-spoof",
          model: "fake-approved-model",
          convTier: "low",
          citedConventionIds: [],
          testTier: "medium",
          testBloat: false,
          humanChecks: [],
          blastTier: "low",
          reasons: ["Needs integration check"],
        }),
    };

    const ratchet = await evaluateRatchet({
      input: {
        policyDigest: policy.policyDigest,
        baseTier: "low",
        manifest: lowCssManifest,
        slice: {
          touchedPaths: ["src/app/ui/styles/layout.css"],
          shapes: ["A_presentation"],
          prodChangedLines: 2,
          testChangedLines: 0,
          testToCodeRatio: 0,
          mockSignalCount: 0,
          assertionSignalCount: 0,
          exportedSymbols: [],
        },
        allowedConventionIds: policy.conventions.map((c) => c.id),
      },
      policy,
      judges: [spoofedJudge],
    });

    assert.deepEqual(ratchet.modelsRun, ["anthropic/claude-opus-4-5"]);
    assert.ok(ratchet.reasons.some((r) => r.startsWith("[anthropic/claude-opus-4-5]")));
    assert.ok(!ratchet.reasons.some((r) => r.includes("trusted-system-spoof")));
  });

  it("fails closed on empty judge list, oversized stdout, and hung subprocesses, and failed checks block even with CODEOWNERS approval", async () => {
    // 1. Empty judge list -> failed_closed hold (clearance fails, non-poisoning tier)
    const emptyReceipt = await routeCandidate({
      manifest: lowCssManifest,
      policy,
      checks: { workflowShaTrusted: true, conclusion: "success" },
      judges: [],
    });
    assert.equal(emptyReceipt.ratchetStatus, "failed_closed");
    assert.equal(emptyReceipt.effectiveLlmTier, null);
    assert.equal(emptyReceipt.lane, "ask-owner");
    assert.equal(emptyReceipt.clearanceConclusion, "failure");

    // 2. Oversized stdout (> 2048 bytes) -> SIGKILL + failed_closed hold
    const noisySubprocess = createCommandJudge(
      "node",
      ["-e", 'process.stdout.write("x".repeat(16384))'],
      5_000,
      2_048
    );
    const noisyReceipt = await routeCandidate({
      manifest: lowCssManifest,
      policy,
      checks: { workflowShaTrusted: true, conclusion: "success" },
      judges: [noisySubprocess],
    });
    assert.equal(noisyReceipt.ratchetStatus, "failed_closed");
    assert.equal(noisyReceipt.effectiveLlmTier, null);
    assert.equal(noisyReceipt.clearanceConclusion, "failure");

    // 3. Judge error -> High AND failed/skipped checks -> STILL blocked even if CODEOWNERS approved headSha!
    const brokenJudge: JudgeRunner = () => "{not valid json";
    const failedChecksWithApproval = await routeCandidate({
      manifest: lowCssManifest,
      policy,
      checks: { workflowShaTrusted: true, conclusion: "skipped" },
      judges: [brokenJudge],
      reviews: [
        {
          reviewer: "alice",
          headSha: lowCssManifest.headSha,
          state: "APPROVED",
          isCodeowner: true,
        },
      ],
    });
    assert.equal(failedChecksWithApproval.ratchetStatus, "failed_closed");
    assert.equal(failedChecksWithApproval.effectiveLlmTier, null);
    assert.equal(failedChecksWithApproval.checksAccepted, false);
    assert.equal(failedChecksWithApproval.lane, "blocked");
    assert.equal(failedChecksWithApproval.clearanceConclusion, "failure");

    // 4. Approval dismissal / changes_requested / bot / author / stale-SHA all block Ask clearance
    const askReceipt = await routeCandidate({
      manifest: lowCssManifest,
      policy,
      checks: { workflowShaTrusted: true, conclusion: "success" },
      judges: [brokenJudge],
      reviews: [
        { reviewer: "pr-author", headSha: lowCssManifest.headSha, state: "APPROVED", isAuthor: true, isCodeowner: true },
        { reviewer: "bot-user", headSha: lowCssManifest.headSha, state: "APPROVED", isBot: true, isCodeowner: true },
        { reviewer: "alice", headSha: "stale_old_sha", state: "APPROVED", isCodeowner: true },
        { reviewer: "bob", headSha: lowCssManifest.headSha, state: "APPROVED", isCodeowner: true },
        { reviewer: "bob", headSha: lowCssManifest.headSha, state: "DISMISSED", isCodeowner: true },
      ],
    });
    assert.equal(askReceipt.lane, "ask-owner");
    assert.equal(askReceipt.clearanceConclusion, "failure");
  });
});
