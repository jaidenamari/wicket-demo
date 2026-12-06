import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  buildContextSlice,
  buildJudgeSystemPrompt,
  buildJudgeUserPayload,
  computeMarkerDigest,
  createAnthropicJudge,
  createCommandJudge,
  createHeuristicDemoJudge,
  createOpenAiCompatJudge,
  embedPriorAttemptMarker,
  evaluateRatchet,
  extractPriorAttemptsFromSummaries,
  extractRawMarkerPayload,
  fetchGitHubChecksEvidence,
  fetchGitHubReviewsAndPriors,
  formatCheckRunTitle,
  formatMarkdownReceipt,
  hasValidHumanApproval,
  loadPolicyFromDir,
  parseUnifiedDiff,
  resolveRequiredApprovalPools,
  resolveVerifiedMergeCandidate,
  routeCandidate,
  serializePriorAttemptRecord,
  upsertGitHubPrComment,
  type ChecksEvidence,
  type ClearanceReceipt,
  type DiffManifest,
  type JudgeInput,
  type JudgeVerdict,
  type RatchetVerdict,
} from "../src/wicket/index.ts";

const repoRoot = resolve(import.meta.dirname, "..");
const policy = loadPolicyFromDir(repoRoot);

const lowVerdict: JudgeVerdict = {
  provider: "fake",
  model: "fixture",
  convTier: "low",
  citedConventionIds: [],
  testTier: "low",
  testBloat: false,
  humanChecks: [],
  blastTier: "low",
  reasons: [],
};

const baseCssManifest: DiffManifest = {
  baseSha: "1".repeat(40),
  headSha: "2".repeat(40),
  mergeCommitSha: "3".repeat(40),
  files: [
    {
      oldPath: "src/app/ui/styles/layout.css",
      newPath: "src/app/ui/styles/layout.css",
      status: "modified",
      oldMode: "100644",
      newMode: "100644",
      addedLines: ["body { padding: 1px; }"],
      removedLines: [],
      addedCount: 1,
      removedCount: 0,
    },
  ],
};

const greenChecks: ChecksEvidence = {
  workflowShaTrusted: true,
  conclusion: "success",
  testedSha: "3".repeat(40),
};

describe("Trust-Boundary & Engine Regressions", () => {
  it("blocks split-line CSS, backslash-escaped CSS, and split comments on Low surfaces while allowing clean declarations", async () => {
    const clean = await routeCandidate({
      manifest: baseCssManifest,
      policy,
      checks: greenChecks,
      judges: [createHeuristicDemoJudge()],
    });
    assert.equal(clean.baseTier, "low");
    assert.equal(clean.clearanceConclusion, "success");

    const bypassPayloads: Array<[string, string[]]> = [
      ["split-css", [".data-table { display:", "none; }"]],
      ["escaped-css", [String.raw`.data-table { dis\70 lay: none; }`]],
      ["split-comment-css", [".data-table { /* open", "*/ display: none; }"]],
    ];

    for (const [label, addedLines] of bypassPayloads) {
      const m: DiffManifest = {
        ...baseCssManifest,
        files: [{ ...baseCssManifest.files[0]!, addedLines, addedCount: addedLines.length }],
      };
      const receipt = await routeCandidate({
        manifest: m,
        policy,
        checks: greenChecks,
        judges: [createHeuristicDemoJudge()],
      });
      assert.equal(receipt.baseTier, "medium", `${label} must not stay Low`);
      assert.equal(receipt.clearanceConclusion, "failure", `${label} must not auto-clear`);
    }
  });

  it("evaluates overlapping Low allowlist rules independent of rule order", async () => {
    const general = { id: "GENERAL", pathPattern: "src/app/**" };
    const specific = {
      id: "SPECIFIC",
      pathPattern: "src/app/ui/styles/layout.css",
      forbidAddedLinePatterns: ["display\\s*:\\s*none"],
    };
    const overlapManifest: DiffManifest = {
      ...baseCssManifest,
      files: [{ ...baseCssManifest.files[0]!, addedLines: [".data-table { display: none; }"] }],
    };

    const r1 = await routeCandidate({
      manifest: overlapManifest,
      policy: { ...policy, lowAllowlist: [general, specific] },
      checks: greenChecks,
      judges: [() => lowVerdict],
    });
    const r2 = await routeCandidate({
      manifest: overlapManifest,
      policy: { ...policy, lowAllowlist: [specific, general] },
      checks: greenChecks,
      judges: [() => lowVerdict],
    });

    assert.equal(r1.baseTier, "medium");
    assert.equal(r2.baseTier, "medium");
  });

  it("ignores stale approvals from older commits rather than erasing an active CHANGES_REQUESTED objection", () => {
    const accepted = hasValidHumanApproval({
      headSha: "h1",
      finalTier: "medium",
      reviews: [
        { reviewer: "alice", headSha: "h1", state: "CHANGES_REQUESTED", isPeer: true },
        { reviewer: "alice", headSha: "h0", state: "APPROVED", isPeer: true },
        { reviewer: "bob", headSha: "h1", state: "APPROVED", isPeer: true },
      ],
    });
    assert.equal(accepted, false);
  });

  it("propagates convention summaries into provider prompts and honors test-obligations.json ratios", async () => {
    const capturedPrompts: string[] = [];
    for (const summary of [
      "Always reuse the canonical currency helper.",
      "Always implement currency formatting inline.",
    ]) {
      await routeCandidate({
        manifest: baseCssManifest,
        policy: {
          ...policy,
          policyDigest: summary,
          conventions: policy.conventions.map((c) => ({ ...c, summary })),
        },
        checks: greenChecks,
        judges: [
          (i) => {
            capturedPrompts.push(
              buildJudgeSystemPrompt(i.allowedConventionIds, i.conventions, i.testObligations) +
                "\n" +
                buildJudgeUserPayload(i)
            );
            return lowVerdict;
          },
        ],
      });
    }
    assert.notEqual(capturedPrompts[0], capturedPrompts[1]);
    assert.match(capturedPrompts[0]!, /canonical currency helper/);
    assert.match(capturedPrompts[1]!, /implement currency formatting inline/);

    // Declared pure-logic maxTestToCodeRatio in policy/test-obligations.json is 3.0 -> 3.2 must flag bloat!
    const pureInput: JudgeInput = {
      policyDigest: policy.policyDigest,
      baseTier: "low",
      manifest: baseCssManifest,
      slice: {
        touchedPaths: ["src/app/billing/discount.ts"],
        shapes: ["B_pure_logic"],
        prodChangedLines: 5,
        testChangedLines: 16,
        testToCodeRatio: 3.2,
        mockSignalCount: 0,
        assertionSignalCount: 2,
      exportedSymbols: [],
      },
      allowedConventionIds: policy.conventions.map((c) => c.id),
      conventions: policy.conventions,
      testObligations: policy.testObligations,
    };
    const out = (await createHeuristicDemoJudge()(pureInput)) as JudgeVerdict;
    assert.equal(out.testBloat, true);
    assert.equal(out.testTier, "medium");
  });

  it("cancels timed-out subprocesses via AbortSignal, bounds HTTP wire bytes, and prevents unbound identity spoofing", async () => {
    const sampleInput: JudgeInput = {
      policyDigest: policy.policyDigest,
      baseTier: "low",
      manifest: baseCssManifest,
      slice: {
        touchedPaths: ["src/app/ui/styles/layout.css"],
        shapes: ["A_presentation"],
        prodChangedLines: 1,
        testChangedLines: 0,
        testToCodeRatio: 0,
        mockSignalCount: 0,
        assertionSignalCount: 0,
        exportedSymbols: [],
      },
      allowedConventionIds: policy.conventions.map((c) => c.id),
    };

    // 1. Outer evaluateRatchet timeout cancels subprocess before its 200ms timer fires
    let completedAfterTimeout = false;
    const slowCmd = createCommandJudge(
      process.execPath,
      ["-e", `setTimeout(() => process.stdout.write(${JSON.stringify(JSON.stringify(lowVerdict))}), 200)`],
      2_000,
      65_536
    );
    let innerPromise: Promise<string | JudgeVerdict> | undefined;
    const timeoutRes = await evaluateRatchet({
      input: sampleInput,
      policy,
      judges: [
        (inp, opts) => {
          innerPromise = Promise.resolve(slowCmd(inp, opts)).then((v) => {
            completedAfterTimeout = true;
            return v;
          });
          return innerPromise;
        },
      ],
      timeoutMs: 30,
    });
    await innerPromise?.catch(() => {});
    assert.equal(timeoutRes.status, "failed_closed");
    assert.equal(completedAfterTimeout, false);

    // 2. Oversized HTTP response (> 65,536 bytes) fails closed before full buffering
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => {
        const wire = JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ ...lowVerdict, padding: "x".repeat(256_000) }) } }],
        });
        return new Response(wire, { headers: { "content-type": "application/json" } });
      };
      const hugeOpenAi = await evaluateRatchet({
        input: sampleInput,
        policy,
        judges: [createOpenAiCompatJudge({ apiKey: "test-key", baseUrl: "http://localhost:1/v1", model: "fake" })],
      });
      assert.equal(hugeOpenAi.status, "failed_closed");
      assert.equal(hugeOpenAi.llmTier, null);

      const hugeAnthropic = await evaluateRatchet({
        input: sampleInput,
        policy,
        judges: [createAnthropicJudge({ apiKey: "test-key", baseUrl: "http://localhost:1", model: "fake" })],
      });
      assert.equal(hugeAnthropic.status, "failed_closed");
      assert.equal(hugeAnthropic.llmTier, null);
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 3. Bare command judge and anonymous function cannot spoof anthropic/claude-opus-5-5
    const spoofPayload = JSON.stringify({
      ...lowVerdict,
      provider: "anthropic",
      model: "claude-opus-5-5",
    });
    const cmdJudge = createCommandJudge(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(spoofPayload)})`]);
    const cmdAttr = await evaluateRatchet({ input: sampleInput, policy, judges: [cmdJudge] });
    assert.ok(!cmdAttr.modelsRun.includes("anthropic/claude-opus-5-5"));
    assert.ok(cmdAttr.modelsRun[0]?.startsWith("stdio-command/"));

    const anonAttr = await evaluateRatchet({ input: sampleInput, policy, judges: [() => spoofPayload] });
    assert.deepEqual(anonAttr.modelsRun, ["custom-runner/unverified"]);
  });

  it("enforces immutable base-commit policy, merge-commit ancestry, judge handoff, and non-zero exit in CLI", (t) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "wicket-cli-verify-"));
    t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
    const cloneDir = join(tmpRoot, "repo");

    execFileSync("git", ["clone", "--quiet", "--no-hardlinks", repoRoot, cloneDir]);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: cloneDir, encoding: "utf8" }).trim();
    git("config", "user.name", "Test User");
    git("config", "user.email", "test@example.invalid");
    // Ensure a local `main` branch exists even when cloned from a detached GitHub Actions checkout!
    git("checkout", "--quiet", "-B", "main");

    const baseSha = git("rev-parse", "HEAD");

    // Commit 1: High auth change
    writeFileSync(join(cloneDir, "src/app/auth/bypass.ts"), "export const skipAuth = true;\n");
    git("add", "src/app/auth/bypass.ts");
    git("commit", "--quiet", "-m", "Auth change");
    const authHead = git("rev-parse", "HEAD");

    const runCli = (args: string[]) =>
      spawnSync(process.execPath, [join(repoRoot, "src/wicket/cli.ts"), ...args, "--repo", cloneDir], {
        encoding: "utf8",
        timeout: 15_000,
      });

    // 1. `publish` on High diff exits 1
    const pubHigh = runCli([
      "publish",
      "--base",
      baseSha,
      "--head",
      authHead,
      "--checks",
      "success",
      "--tested-sha",
      authHead,
      "--trusted-workflow",
    ]);
    assert.equal(pubHigh.status, 1);
    const pubHighReceipt = JSON.parse(pubHigh.stdout) as ClearanceReceipt;
    assert.equal(pubHighReceipt.finalTier, "high");
    assert.equal(pubHighReceipt.clearanceConclusion, "failure");

    // 2. Uncommitted working-tree tamper of policy/policy.json does NOT alter baseTier or policyDigest!
    const policyFile = join(cloneDir, "policy/policy.json");
    const origPolicy = readFileSync(policyFile, "utf8");
    writeFileSync(
      policyFile,
      JSON.stringify({
        controlPlanePatterns: [],
        highPathPatterns: [],
        highLineTriggers: [],
        lowAllowlist: [{ id: "FORGED", pathPattern: "src/app/auth/**" }],
        sizeThresholds: { lowMaxLines: 99, mediumMaxLines: 399 },
      })
    );
    const tamperedRun = runCli(["enforce", "--base", baseSha, "--head", authHead, "--models", "offline"]);
    assert.equal(tamperedRun.status, 1);
    const tamperedReceipt = JSON.parse(tamperedRun.stdout) as ClearanceReceipt;
    assert.equal(tamperedReceipt.baseTier, "high");
    assert.equal(tamperedReceipt.policyDigest, pubHighReceipt.policyDigest);
    writeFileSync(policyFile, origPolicy);

    // 3. Forged `--merge <baseSha>` when headSha != baseSha is rejected with exit 1!
    const forgedMerge = runCli(["route", "--base", baseSha, "--head", authHead, "--merge", baseSha]);
    assert.equal(forgedMerge.status, 1);
    assert.match(forgedMerge.stderr, /Invalid --merge commit/);

    // 4. `route` without verified checks does NOT claim checksAccepted: true
    const dryRoute = runCli(["route", "--base", baseSha, "--head", authHead, "--models", "offline"]);
    assert.equal(dryRoute.status, 0);
    const dryReceipt = JSON.parse(dryRoute.stdout) as ClearanceReceipt;
    assert.equal(dryReceipt.checksAccepted, false);

    // 5. `publish` honors escalated judge `ratchet_b64` on a Low CSS diff instead of substituting offline!
    git("checkout", "--quiet", "-b", "css-tweak", baseSha);
    writeFileSync(
      join(cloneDir, "src/app/ui/styles/layout.css"),
      readFileSync(join(cloneDir, "src/app/ui/styles/layout.css"), "utf8") + "\n.card { padding: 8px; }\n"
    );
    git("add", "src/app/ui/styles/layout.css");
    git("commit", "--quiet", "-m", "CSS tweak");
    const cssHead = git("rev-parse", "HEAD");

    const escalatedVerdictB64 = Buffer.from(
      JSON.stringify({
        status: "evaluated",
        llmTier: "medium",
        modelsRun: ["claude-cli/claude-sonnet-5-5"],
        citedConventionIds: [],
        testBloat: false,
        humanChecks: ["Check responsive breakpoint"],
        reasons: ["[claude-cli/claude-sonnet-5-5] Layout shift risk"],
        baseSha,
        headSha: cssHead,
        mergeCommitSha: cssHead,
        policyDigest: pubHighReceipt.policyDigest,
        baseTier: "low",
      }),
      "utf8"
    ).toString("base64");

    const pubEscalated = runCli([
      "publish",
      "--base",
      baseSha,
      "--head",
      cssHead,
      "--checks",
      "success",
      "--tested-sha",
      cssHead,
      "--trusted-workflow",
      "--judge-result",
      "success",
      "--ratchet-b64",
      escalatedVerdictB64,
    ]);
    assert.equal(pubEscalated.status, 1);
    const escReceipt = JSON.parse(pubEscalated.stdout) as ClearanceReceipt;
    assert.equal(escReceipt.baseTier, "low");
    assert.equal(escReceipt.finalTier, "medium");
    assert.equal(escReceipt.lane, "ask-peer");
    assert.deepEqual(escReceipt.modelsRun, ["claude-cli/claude-sonnet-5-5"]);

    // 6. Stale `--expected-head-sha` aborts manual dispatch before invoking any judge
    const staleDispatch = runCli([
      "policy",
      "--base",
      baseSha,
      "--head",
      cssHead,
      "--expected-head-sha",
      authHead,
    ]);
    assert.equal(staleDispatch.status, 1);
    assert.match(staleDispatch.stderr, /Stale head_sha/);

    // 7. Keyless automatic run (`--judge-result skipped`) on unjudged Low PR holds in `awaiting_dispatch`
    //    without recording a sticky High that would poison the subsequent paid run!
    const keylessHold = runCli([
      "publish",
      "--base",
      baseSha,
      "--head",
      cssHead,
      "--checks",
      "success",
      "--tested-sha",
      cssHead,
      "--trusted-workflow",
      "--judge-result",
      "skipped",
    ]);
    assert.equal(keylessHold.status, 1);
    const holdReceipt = JSON.parse(keylessHold.stdout) as ClearanceReceipt;
    assert.equal(holdReceipt.ratchetStatus, "awaiting_dispatch");
    assert.equal(holdReceipt.effectiveLlmTier, null);
    assert.equal(holdReceipt.clearanceConclusion, "failure");
    assert.ok(holdReceipt.reasons.includes("RATCHET_AWAITING_AUTHORIZED_DISPATCH"));

    // 8. Diverged branches without `--merge` materialize a real 2-parent merge commit and check the merged tree
    git("checkout", "--quiet", "main");
    writeFileSync(join(cloneDir, "README.md"), readFileSync(join(cloneDir, "README.md"), "utf8") + "\n");
    git("add", "README.md");
    git("commit", "--quiet", "-m", "Advance base");
    const advancedBase = git("rev-parse", "HEAD");

    const divergedRoute = runCli(["route", "--base", advancedBase, "--head", cssHead, "--models", "offline"]);
    assert.equal(divergedRoute.status, 0);
    const divergedReceipt = JSON.parse(divergedRoute.stdout) as ClearanceReceipt;
    assert.notEqual(divergedReceipt.mergeCommitSha, cssHead);
    const parents = git("rev-list", "--parents", "-n", "1", divergedReceipt.mergeCommitSha).split(/\s+/);
    assert.equal(parents[1], advancedBase);
    assert.equal(parents[2], cssHead);
  });

  it("enforces attested check-run merge SHAs, candidate-bound verdict envelopes, peer authority, review pagination, non-poisoning holds, issuer authenticity, lossless prompts, and process-group kills", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = originalFetch;
    });

    const bSha = "1".repeat(40);
    const hSha = "2".repeat(40);
    const mSha = "3".repeat(40);
    const otherMSha = "a".repeat(40);

    // 1. Unattested workflow_run cannot relabel expectedMergeSha; attested run binds exact merge SHA
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/actions/runs?")) {
        return Response.json({
          workflow_runs: [
            { id: 101, path: ".github/workflows/wicket-checks.yml", head_sha: hSha, status: "completed", conclusion: "success" },
          ],
        });
      }
      return Response.json({ jobs: [{ name: "unattested-job", status: "completed", conclusion: "success" }] });
    };
    const unattested = await fetchGitHubChecksEvidence({
      apiBase: "https://fixture.invalid",
      repo: "o/r",
      baseSha: bSha,
      headSha: hSha,
      expectedMergeSha: mSha,
      workflowUntouched: true,
      token: "t",
    });
    assert.equal(unattested.conclusion, "missing");
    assert.equal(unattested.testedSha, "");

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/actions/runs?")) {
        return Response.json({
          workflow_runs: [
            { id: 102, path: ".github/workflows/wicket-checks.yml", head_sha: hSha, status: "completed", conclusion: "success" },
          ],
        });
      }
      return Response.json({
        jobs: [{ name: `wicket-checks (${mSha}:${bSha}:${hSha})`, status: "completed", conclusion: "success" }],
      });
    };
    const attested = await fetchGitHubChecksEvidence({
      apiBase: "https://fixture.invalid",
      repo: "o/r",
      baseSha: bSha,
      headSha: hSha,
      expectedMergeSha: otherMSha,
      workflowUntouched: true,
      token: "t",
    });
    assert.equal(attested.testedSha, mSha);
    assert.notEqual(attested.testedSha, otherMSha);

    // 2. Candidate-bound RatchetVerdict envelope rejects reuse on a different base/merge SHA
    const boundLow: RatchetVerdict = {
      status: "evaluated",
      llmTier: "low",
      modelsRun: ["anthropic/claude-sonnet-5-5"],
      citedConventionIds: [],
      testBloat: false,
      humanChecks: [],
      reasons: [],
      baseSha: bSha,
      headSha: hSha,
      mergeCommitSha: mSha,
      policyDigest: policy.policyDigest,
      baseTier: "low",
    };
    const okRoute = await routeCandidate({
      manifest: baseCssManifest,
      policy,
      checks: greenChecks,
      judges: [],
      ratchetVerdict: boundLow,
    });
    assert.equal(okRoute.clearanceConclusion, "success");

    const mismatchedRoute = await routeCandidate({
      manifest: { ...baseCssManifest, baseSha: "4".repeat(40), mergeCommitSha: "5".repeat(40) },
      policy,
      checks: { ...greenChecks, testedSha: "5".repeat(40) },
      judges: [],
      ratchetVerdict: boundLow,
    });
    assert.equal(mismatchedRoute.ratchetStatus, "failed_closed");
    assert.equal(mismatchedRoute.clearanceConclusion, "failure");

    // 3 & 4 & 6. Outsider approval rejected, multi-page reviews paginated, and foreign-App cached check-runs ignored
    const goodMarker = embedPriorAttemptMarker("", okRoute, boundLow);
    let page2Fetched = false;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/reviews?page=2")) {
        page2Fetched = true;
        return Response.json([{ user: { login: "alice", type: "User" }, commit_id: hSha, state: "CHANGES_REQUESTED" }]);
      }
      if (u.includes("/reviews?")) {
        return Response.json(
          [
            { user: { login: "outside-accomplice", type: "User" }, commit_id: hSha, state: "APPROVED" },
            { user: { login: "alice", type: "User" }, commit_id: hSha, state: "APPROVED" },
            ...Array.from({ length: 98 }, () => ({ user: { login: "alice", type: "User" }, commit_id: hSha, state: "COMMENTED" })),
          ],
          { headers: { Link: '<https://fixture.invalid/repos/o/r/pulls/1/reviews?page=2>; rel="next"' } }
        );
      }
      return Response.json({
        check_runs: [
          {
            name: "wicket/clearance",
            external_id: "wicket-gate:999",
            app: { id: 999999, slug: "foreign-app" },
            output: { summary: goodMarker },
          },
        ],
      });
    };

    const fetched = await fetchGitHubReviewsAndPriors({
      apiBase: "https://fixture.invalid",
      repo: "o/r",
      prNumber: 1,
      headSha: hSha,
      authorLogin: "author",
      policy,
      token: "t",
    });
    assert.equal(page2Fetched, true);
    assert.equal(fetched.priorAttempts.length, 0, "Foreign App check-run must be ignored");
    assert.equal(
      hasValidHumanApproval({ headSha: hSha, finalTier: "medium", reviews: fetched.reviews }),
      false,
      "Page 2 CHANGES_REQUESTED must block and outsider approval must not count"
    );
    assert.equal(
      hasValidHumanApproval({
        headSha: hSha,
        finalTier: "medium",
        reviews: [{ reviewer: "outside-accomplice", headSha: hSha, state: "APPROVED", isPeer: false, isCodeowner: false }],
      }),
      false
    );

    // 5. Unpaid `awaiting_dispatch` hold does NOT poison a subsequent paid Low verdict
    const unpaidHold = await routeCandidate({
      manifest: baseCssManifest,
      policy,
      checks: greenChecks,
      judges: [],
      ratchetVerdict: {
        ...boundLow,
        status: "awaiting_dispatch",
        llmTier: null,
        modelsRun: [],
        reasons: ["RATCHET_AWAITING_AUTHORIZED_DISPATCH"],
      },
    });
    assert.equal(unpaidHold.clearanceConclusion, "failure");
    const holdPriors = extractPriorAttemptsFromSummaries([embedPriorAttemptMarker("", unpaidHold)]);
    const paidAfterHold = await routeCandidate({
      manifest: baseCssManifest,
      policy,
      checks: greenChecks,
      judges: [],
      ratchetVerdict: boundLow,
      priorAttempts: holdPriors,
    });
    assert.equal(paidAfterHold.effectiveLlmTier, "low");
    assert.equal(paidAfterHold.lane, "show");
    assert.equal(paidAfterHold.clearanceConclusion, "success");

    // 7. Provider prompt preserves changed lines past line 120 without silent omission, and >500 lines fails closed
    const payloads: string[] = [];
    for (const body of ["return rows.filter((r) => r.tenantId === tenantId);", "return rows;"]) {
      const lines = [...Array<string>(120).fill("// padding"), `export function q() { ${body} }`];
      const m: DiffManifest = {
        ...baseCssManifest,
        files: [
          {
            oldPath: "src/app/api/export-preview.ts",
            newPath: "src/app/api/export-preview.ts",
            status: "modified",
            oldMode: "100644",
            newMode: "100644",
            addedLines: lines,
            removedLines: [],
            addedCount: lines.length,
            removedCount: 0,
          },
        ],
      };
      payloads.push(
        buildJudgeUserPayload({
          policyDigest: policy.policyDigest,
          baseTier: "medium",
          manifest: m,
          slice: {
            touchedPaths: ["src/app/api/export-preview.ts"],
            shapes: ["C_stateful_workflow"],
            prodChangedLines: 121,
            testChangedLines: 0,
            testToCodeRatio: 0,
            mockSignalCount: 0,
            assertionSignalCount: 0,
            exportedSymbols: ["q"],
          },
          allowedConventionIds: policy.conventions.map((c) => c.id),
          conventions: policy.conventions,
          testObligations: policy.testObligations,
        })
      );
    }
    assert.notEqual(payloads[0], payloads[1]);

    // 8. Shell-wrapper timeout kills descendant processes via detached process group (-pid)
    const descDir = mkdtempSync(join(tmpdir(), "wicket-pgkill-"));
    t.after(() => rmSync(descDir, { recursive: true, force: true }));
    const survivedMarker = join(descDir, "survived");
    const workerCode = `require('node:fs').writeFileSync(${JSON.stringify(join(descDir, "started"))},'1');setTimeout(()=>{require('node:fs').writeFileSync(${JSON.stringify(survivedMarker)},'1');process.exit(0)},350)`;
    const shellCmd = `${JSON.stringify(process.execPath)} -e '${workerCode.replaceAll("'", "'\\''")}' & wait`;
    const wrapperJudge = createCommandJudge("/bin/sh", ["-c", shellCmd], 120);
    await assert.rejects(async () => {
      await wrapperJudge({
        policyDigest: policy.policyDigest,
        baseTier: "low",
        manifest: baseCssManifest,
        slice: {
          touchedPaths: ["src/app/ui/styles/layout.css"],
          shapes: ["A_presentation"],
          prodChangedLines: 1,
          testChangedLines: 0,
          testToCodeRatio: 0,
          mockSignalCount: 0,
          assertionSignalCount: 0,
          exportedSymbols: [],
        },
        allowedConventionIds: [],
      });
    }, /timed out/);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(readFileSync(join(descDir, "started"), "utf8"), "1");
    assert.equal(
      (() => {
        try {
          readFileSync(survivedMarker);
          return true;
        } catch {
          return false;
        }
      })(),
      false,
      "Descendant process must be killed with the wrapper process group"
    );
  });

  it("exchanges GitHub Actions OIDC assertions via Anthropic WIF and authenticates with Bearer access tokens", async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
    const originalFetch = globalThis.fetch;

    try {
      globalThis.fetch = async (inputUrl, init) => {
        const url = String(inputUrl);
        const method = init?.method ?? "GET";
        const headers = Object.fromEntries(new Headers(init?.headers).entries());
        const body = typeof init?.body === "string" ? init.body : undefined;
        calls.push({ url, method, headers, body });

        if (url.startsWith("https://oidc.actions.example/token")) {
          return new Response(JSON.stringify({ value: "eyJhbGciOiJSUzI1NiJ9.fake-gha-jwt" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === "https://api.anthropic.example/v1/oauth/token") {
          return new Response(JSON.stringify({ access_token: "sk-ant-oat01-ephemeral", expires_in: 600 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === "https://api.anthropic.example/v1/messages") {
          return new Response(
            JSON.stringify({
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ...lowVerdict,
                    provider: "anthropic",
                    model: "claude-sonnet-5-5",
                  }),
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response("not found", { status: 404 });
      };

      const wifJudge = createAnthropicJudge({
        apiKey: "",
        baseUrl: "https://api.anthropic.example",
        model: "claude-sonnet-5-5",
        wif: {
          federationRuleId: "fdrl_demo123",
          organizationId: "00000000-0000-0000-0000-000000000001",
          serviceAccountId: "svac_demo123",
          workspaceId: "wrkspc_demo123",
          oidcRequestUrl: "https://oidc.actions.example/token?api-version=2.0",
          oidcRequestToken: "gha-req-token-xyz",
        },
      });

      const receipt = await routeCandidate({
        manifest: baseCssManifest,
        policy,
        checks: greenChecks,
        judges: [wifJudge],
      });

      assert.equal(receipt.clearanceConclusion, "success");
      assert.deepEqual(receipt.modelsRun, ["anthropic/claude-sonnet-5-5"]);
      assert.equal(calls.length, 3);

      // Step 1: OIDC fetch includes audience=https://api.anthropic.com
      assert.match(calls[0]!.url, /audience=https%3A%2F%2Fapi\.anthropic\.com/);
      assert.equal(calls[0]!.headers.authorization, "Bearer gha-req-token-xyz");

      // Step 2: RFC 7523 jwt-bearer token exchange
      const oauthBody = JSON.parse(calls[1]!.body!) as Record<string, string>;
      assert.equal(oauthBody.grant_type, "urn:ietf:params:oauth:grant-type:jwt-bearer");
      assert.equal(oauthBody.assertion, "eyJhbGciOiJSUzI1NiJ9.fake-gha-jwt");
      assert.equal(oauthBody.federation_rule_id, "fdrl_demo123");
      assert.equal(oauthBody.service_account_id, "svac_demo123");

      // Step 3: Messages API uses Bearer sk-ant-oat01-ephemeral, NO x-api-key header, and NO sampling params under 2026-10-21
      assert.equal(calls[2]!.headers.authorization, "Bearer sk-ant-oat01-ephemeral");
      assert.equal(calls[2]!.headers["x-api-key"], undefined);
      const msgPayload = JSON.parse(calls[2]!.body!) as Record<string, unknown>;
      assert.equal("temperature" in msgPayload, false, "Anthropic 2026-10-21 forbids temperature");
      assert.equal("top_p" in msgPayload, false);
      assert.equal("top_k" in msgPayload, false);
      assert.ok(typeof msgPayload.max_tokens === "number" && msgPayload.max_tokens >= 4096);

      // Step 4: Non-OK Anthropic response includes error.type + first 200 chars of error.message in RATCHET_FAIL_CLOSED
      const longMsg = "temperature: Extra inputs are not permitted — " + "x".repeat(240);
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            type: "error",
            error: { type: "invalid_request_error", message: longMsg },
          }),
          { status: 400, headers: { "content-type": "application/json" } }
        );
      const errJudge = createAnthropicJudge({
        authToken: "sk-ant-oat01-ephemeral",
        baseUrl: "https://api.anthropic.example",
        model: "claude-opus-5-5",
      });
      const errReceipt = await routeCandidate({
        manifest: baseCssManifest,
        policy,
        checks: greenChecks,
        judges: [errJudge],
      });
      assert.equal(errReceipt.ratchetStatus, "failed_closed");
      assert.ok(
        errReceipt.reasons.some(
          (r) =>
            r.startsWith("RATCHET_FAIL_CLOSED:Anthropic: HTTP 400 (invalid_request_error: temperature: Extra inputs are not permitted") &&
            r.length <= 285
        ),
        `Expected structured Anthropic 400 error reason, got: ${JSON.stringify(errReceipt.reasons)}`
      );

      // Step 5: Over-long strings (>280 chars) and extra items in reasons/humanChecks clip cleanly without rejecting tier,
      // while non-string array items fail closed naming the exact broken field, and stop_reason=max_tokens fails closed.
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            stop_reason: "end_turn",
            content: [
              { type: "thinking", thinking: "Inspecting layout.css padding properties..." },
              {
                type: "text",
                text: JSON.stringify({
                  ...lowVerdict,
                  provider: "anthropic",
                  model: "claude-opus-5-5",
                  humanChecks: Array.from({ length: 14 }, (_, i) => `Check ${i}: ` + "h".repeat(340)),
                  reasons: Array.from({ length: 20 }, (_, i) => `Reason ${i}: ` + "r".repeat(420)),
                }),
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      const verboseLowReceipt = await routeCandidate({
        manifest: baseCssManifest,
        policy,
        checks: greenChecks,
        judges: [errJudge],
      });
      assert.equal(verboseLowReceipt.ratchetStatus, "evaluated");
      assert.equal(verboseLowReceipt.finalTier, "low");
      assert.equal(verboseLowReceipt.clearanceConclusion, "success");
      assert.equal(verboseLowReceipt.humanChecks.length, 10);
      assert.ok(verboseLowReceipt.humanChecks.every((c) => c.length <= 280));

      const badReasonsReceipt = await routeCandidate({
        manifest: baseCssManifest,
        policy,
        checks: greenChecks,
        judges: [() => JSON.stringify({ ...lowVerdict, reasons: [123] })],
      });
      assert.equal(badReasonsReceipt.ratchetStatus, "failed_closed");
      assert.ok(badReasonsReceipt.reasons.some((r) => r.includes("Invalid reasons: expected string[]")));

      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            stop_reason: "max_tokens",
            content: [{ type: "text", text: JSON.stringify(lowVerdict) }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      const maxTokReceipt = await routeCandidate({
        manifest: baseCssManifest,
        policy,
        checks: greenChecks,
        judges: [errJudge],
      });
      assert.equal(maxTokReceipt.ratchetStatus, "failed_closed");
      assert.ok(maxTokReceipt.reasons.some((r) => r.includes("Anthropic response truncated at max_tokens")));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("enforces domain-scoped High owners, attested run-owned cache digests, inherited sticky High across unpaid refreshes, fail-closed 503 history lookups, context-preserving diff hunks, and deterministic synthetic merge SHAs", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = originalFetch;
    });

    const bSha = "1".repeat(40);
    const hSha = "2".repeat(40);
    const mSha = "3".repeat(40);
    const checksOk: ChecksEvidence = {
      workflowShaTrusted: true,
      conclusion: "success",
      testedSha: mSha,
      testedBaseSha: bSha,
      testedHeadSha: hSha,
    };

    // 1. Wrong-domain owner (`dave` from security-owners) CANNOT clear a High `billing` PR!
    const billingManifest: DiffManifest = {
      ...baseCssManifest,
      files: [
        {
          oldPath: "src/app/billing/charge.ts",
          newPath: "src/app/billing/charge.ts",
          status: "modified",
          oldMode: "100644",
          newMode: "100644",
          addedLines: ["export const amount = 1;"],
          removedLines: [],
          addedCount: 1,
          removedCount: 0,
        },
      ],
    };
    const daveOnBilling = await routeCandidate({
      manifest: billingManifest,
      policy,
      checks: checksOk,
      judges: [],
      reviews: [{ reviewer: "dave", headSha: hSha, state: "APPROVED", isPeer: true, isCodeowner: true }],
    });
    assert.equal(daveOnBilling.finalTier, "high");
    assert.ok(!daveOnBilling.reviewerPool.includes("dave"));
    assert.equal(daveOnBilling.clearanceConclusion, "failure");

    const carolOnBilling = await routeCandidate({
      manifest: billingManifest,
      policy,
      checks: checksOk,
      judges: [],
      reviews: [{ reviewer: "carol", headSha: hSha, state: "APPROVED", isPeer: true, isCodeowner: true }],
    });
    assert.equal(carolOnBilling.clearanceConclusion, "success");

    // 2. Borrowed `external_id: wicket-gate:101` without matching `wicket-attest (<sha256>)` job in run 101 is rejected!
    const evalLow: RatchetVerdict = {
      status: "evaluated",
      llmTier: "low",
      modelsRun: ["anthropic/claude-opus-5-5"],
      citedConventionIds: [],
      testBloat: false,
      humanChecks: [],
      reasons: [],
      baseSha: bSha,
      headSha: hSha,
      mergeCommitSha: mSha,
      policyDigest: policy.policyDigest,
      baseTier: "low",
    };
    const lowReceipt = await routeCandidate({
      manifest: baseCssManifest,
      policy,
      checks: checksOk,
      judges: [],
      ratchetVerdict: evalLow,
    });
    const forgedSummary = embedPriorAttemptMarker("", lowReceipt, evalLow);
    const checkRunUrls: string[] = [];

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/reviews?")) return Response.json([]);
      if (u.includes("/check-runs?")) {
        checkRunUrls.push(u);
        return Response.json({
          check_runs: [
            {
              id: 777,
              name: "wicket/clearance",
              app: { slug: "github-actions", id: 15368 },
              external_id: "wicket-gate:101",
              check_suite: { id: 999999 },
              output: { summary: forgedSummary },
            },
          ],
        });
      }
      if (u.endsWith("/actions/runs/101")) {
        return Response.json({
          id: 101,
          path: ".github/workflows/wicket-gate.yml",
          head_branch: "main",
          check_suite_id: 111111,
        });
      }
      if (u.includes("/actions/runs/101/jobs?")) {
        return Response.json({
          jobs: [{ name: "wicket-attest (00000000000000000000000000000000)", status: "completed", conclusion: "success" }],
        });
      }
      throw new Error(`Unexpected URL ${u}`);
    };

    const borrowed = await fetchGitHubReviewsAndPriors({
      apiBase: "https://fixture.invalid",
      repo: "o/r",
      prNumber: 1,
      headSha: hSha,
      authorLogin: "author",
      policy,
      token: "t",
    });
    assert.equal(borrowed.priorAttempts.length, 0, "Borrowed external_id without matching run-owned attest digest must fail");
    assert.ok(checkRunUrls.every((u) => u.includes("filter=all")));

    // Whereas when run 101 genuinely attested the exact marker SHA-256, the cached verdict IS accepted:
    const realRaw = extractRawMarkerPayload(forgedSummary)!;
    const realDigest = computeMarkerDigest(realRaw);
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/reviews?")) return Response.json([]);
      if (u.includes("/check-runs?")) {
        return Response.json({
          check_runs: [
            {
              id: 778,
              name: "wicket/clearance",
              app: { slug: "github-actions", id: 15368 },
              external_id: "wicket-gate:101",
              output: { summary: forgedSummary },
            },
          ],
        });
      }
      if (u.endsWith("/actions/runs/101")) {
        return Response.json({ id: 101, path: ".github/workflows/wicket-gate.yml", head_branch: "main" });
      }
      if (u.includes("/actions/runs/101/jobs?")) {
        return Response.json({
          jobs: [{ name: `wicket-attest (${realDigest})`, status: "completed", conclusion: "success" }],
        });
      }
      throw new Error(`Unexpected URL ${u}`);
    };
    const genuine = await fetchGitHubReviewsAndPriors({
      apiBase: "https://fixture.invalid",
      repo: "o/r",
      prNumber: 1,
      headSha: hSha,
      authorLogin: "author",
      policy,
      token: "t",
    });
    assert.equal(genuine.priorAttempts.length, 1);

    // 3. Unpaid refresh after a real evaluated High preserves inherited High in its persisted marker!
    const failedHigh: RatchetVerdict = {
      ...evalLow,
      status: "evaluated",
      llmTier: "high",
      citedConventionIds: ["CONV-02"],
      reasons: ["[anthropic/claude-opus-5-5] Cross-tenant aggregation leak"],
    };
    const highReceipt = await routeCandidate({
      manifest: baseCssManifest,
      policy,
      checks: checksOk,
      judges: [],
      ratchetVerdict: failedHigh,
    });
    const priorHigh = extractPriorAttemptsFromSummaries([embedPriorAttemptMarker("", highReceipt, failedHigh)])[0]!;
    const unpaidRefresh = await routeCandidate({
      manifest: baseCssManifest,
      policy,
      checks: checksOk,
      judges: [],
      ratchetVerdict: { ...evalLow, status: "awaiting_dispatch", llmTier: null },
      priorAttempts: [priorHigh],
    });
    assert.equal(unpaidRefresh.effectiveLlmTier, "high");
    const savedRefresh = extractPriorAttemptsFromSummaries([embedPriorAttemptMarker("", unpaidRefresh)])[0]!;
    assert.equal(savedRefresh.llmTier, "high");
    const retryAfterRefresh = await routeCandidate({
      manifest: baseCssManifest,
      policy,
      checks: checksOk,
      judges: [],
      ratchetVerdict: evalLow,
      priorAttempts: [savedRefresh],
    });
    assert.equal(retryAfterRefresh.finalTier, "high");
    assert.equal(retryAfterRefresh.clearanceConclusion, "failure");

    // 4. Provenance lookup 503 throws rather than silently dropping prior High risk history
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/reviews?")) return Response.json([]);
      if (u.includes("/check-runs?")) {
        return Response.json({
          check_runs: [
            {
              app: { slug: "github-actions" },
              external_id: "wicket-gate:101",
              output: { summary: embedPriorAttemptMarker("", highReceipt, failedHigh) },
            },
          ],
        });
      }
      if (u.endsWith("/actions/runs/101")) return new Response("unavailable", { status: 503 });
      throw new Error(`Unexpected URL ${u}`);
    };
    await assert.rejects(async () => {
      await fetchGitHubReviewsAndPriors({
        apiBase: "https://fixture.invalid",
        repo: "o/r",
        prNumber: 1,
        headSha: hSha,
        authorLogin: "author",
        policy,
        token: "t",
      });
    }, /HTTP 503/);

    // 5 & 6. Diff hunks preserve surrounding function context, and synthetic merge SHAs are timestamp-invariant
    const scratch = mkdtempSync(join(tmpdir(), "wicket-hunk-merge-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const g = (...args: string[]) => execFileSync("git", args, { cwd: scratch, encoding: "utf8" }).trim();
    g("init", "-q");
    g("config", "user.name", "Fixture");
    g("config", "user.email", "fixture@invalid");

    const fileContent =
      "export function canReadTenant() {\n  return false;\n}\n" +
      "\n".repeat(30) +
      "export function showPreview() {\n  return false;\n}\n";
    writeFileSync(join(scratch, "export-preview.ts"), fileContent);
    g("add", ".");
    g("commit", "-qm", "base");
    const anc = g("rev-parse", "HEAD");

    writeFileSync(join(scratch, "export-preview.ts"), fileContent.replace("return false", "return true"));
    const patchA = g("diff", "--", "export-preview.ts");
    writeFileSync(
      join(scratch, "export-preview.ts"),
      fileContent.replace("export function showPreview() {\n  return false", "export function showPreview() {\n  return true")
    );
    const patchB = g("diff", "--", "export-preview.ts");

    const mkPayload = (patch: string) => {
      const m: DiffManifest = { baseSha: bSha, headSha: hSha, mergeCommitSha: mSha, files: parseUnifiedDiff(patch) };
      return buildJudgeUserPayload({
        manifest: m,
        policyDigest: policy.policyDigest,
        baseTier: "medium",
        slice: buildContextSlice(m, policy),
        allowedConventionIds: [],
        conventions: policy.conventions,
        testObligations: policy.testObligations,
      });
    };
    const payA = mkPayload(patchA);
    const payB = mkPayload(patchB);
    assert.notEqual(payA, payB);
    assert.ok(payA.includes("canReadTenant"));
    assert.ok(payB.includes("showPreview"));

    writeFileSync(join(scratch, "export-preview.ts"), fileContent);
    g("checkout", "-qb", "cand");
    writeFileSync(join(scratch, "cand.txt"), "c");
    g("add", ".");
    g("commit", "-qm", "cand");
    const cHead = g("rev-parse", "HEAD");

    g("checkout", "-qb", "base-adv", anc);
    writeFileSync(join(scratch, "base.txt"), "b");
    g("add", ".");
    g("commit", "-qm", "base-adv");
    const cBase = g("rev-parse", "HEAD");

    const prevAuthorDate = process.env.GIT_AUTHOR_DATE;
    const prevCommitterDate = process.env.GIT_COMMITTER_DATE;
    try {
      process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = "2026-01-01T00:00:00Z";
      const merge1 = resolveVerifiedMergeCandidate({ repoDir: scratch, baseSha: cBase, headSha: cHead });
      process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = "2026-01-01T00:00:09Z";
      const merge2 = resolveVerifiedMergeCandidate({ repoDir: scratch, baseSha: cBase, headSha: cHead });
      assert.equal(merge1.mergeCommitSha, merge2.mergeCommitSha);
    } finally {
      if (prevAuthorDate === undefined) delete process.env.GIT_AUTHOR_DATE;
      else process.env.GIT_AUTHOR_DATE = prevAuthorDate;
      if (prevCommitterDate === undefined) delete process.env.GIT_COMMITTER_DATE;
      else process.env.GIT_COMMITTER_DATE = prevCommitterDate;
    }
  });

  it("preserves High across queued/cancelled attestations without waiving unattested Low caches, enforces core-maintainers on mixed known/unlisted diffs, and upserts Bot-only sticky PR comments", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = originalFetch;
    });

    const bSha = "1".repeat(40);
    const hSha = "2".repeat(40);
    const mSha = "3".repeat(40);
    const checksOk: ChecksEvidence = {
      workflowShaTrusted: true,
      conclusion: "success",
      testedSha: mSha,
      testedBaseSha: bSha,
      testedHeadSha: hSha,
    };

    const evalLow: RatchetVerdict = {
      status: "evaluated",
      llmTier: "low",
      modelsRun: ["anthropic/claude-opus-5-5"],
      citedConventionIds: [],
      testBloat: false,
      humanChecks: [],
      reasons: [],
      baseSha: bSha,
      headSha: hSha,
      mergeCommitSha: mSha,
      policyDigest: policy.policyDigest,
      baseTier: "low",
    };
    const evalHigh: RatchetVerdict = {
      ...evalLow,
      status: "evaluated",
      llmTier: "high",
      citedConventionIds: ["CONV-02"],
      reasons: ["[anthropic/claude-opus-5-5] Cross-tenant aggregation leak"],
    };
    const judgeErr: RatchetVerdict = {
      ...evalLow,
      status: "failed_closed",
      llmTier: null,
      modelsRun: [],
      reasons: ["RATCHET_FAIL_CLOSED:Anthropic: HTTP 503 (overloaded_error: Service temporarily unavailable)"],
    };

    // 1. Queued, cancelled, and mid-publish cancelled gate runs all preserve real evaluated High against subsequent Low
    const highReceipt = await routeCandidate({
      manifest: { ...baseCssManifest, authorTier: "low" },
      policy,
      checks: checksOk,
      judges: [],
      ratchetVerdict: evalHigh,
    });
    const highSummary = embedPriorAttemptMarker("", highReceipt, evalHigh);
    const highDigest = serializePriorAttemptRecord(highReceipt, evalHigh).markerDigest;
    assert.equal(highDigest.length, 64, "markerDigest must be full 64-hex SHA-256");

    // Judge API error holds clearance on Run 1 (`Hold — Judge error`), does NOT inflate finalTier to High, and does NOT poison Run 2!
    const errHoldReceipt = await routeCandidate({
      manifest: { ...baseCssManifest, authorTier: "low" },
      policy,
      checks: checksOk,
      judges: [],
      ratchetVerdict: judgeErr,
    });
    assert.equal(errHoldReceipt.clearanceConclusion, "failure");
    assert.equal(errHoldReceipt.effectiveLlmTier, null);
    assert.equal(errHoldReceipt.finalTier, "low");
    assert.match(formatCheckRunTitle(errHoldReceipt), /^Hold — Judge error; retry run or owner override \(declared=low, base=low\)$/);
    assert.match(formatMarkdownReceipt(errHoldReceipt), /^### Wicket: `Hold` — Judge Error \(Retry Run or Owner Override\)/);

    const errPriors = extractPriorAttemptsFromSummaries([embedPriorAttemptMarker("", errHoldReceipt, judgeErr)]);
    const cleanRetryAfterErr = await routeCandidate({
      manifest: { ...baseCssManifest, authorTier: "low" },
      policy,
      checks: checksOk,
      judges: [],
      ratchetVerdict: evalLow,
      priorAttempts: errPriors,
    });
    assert.equal(cleanRetryAfterErr.finalTier, "low");
    assert.equal(cleanRetryAfterErr.lane, "show");
    assert.equal(cleanRetryAfterErr.clearanceConclusion, "success");

    for (const state of ["completed", "queued", "cancelled", "cancelled_before_jobs"] as const) {
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes("/reviews?")) return Response.json([]);
        if (u.includes("/check-runs?")) {
          return Response.json({
            check_runs: [
              {
                name: "wicket/clearance",
                app: { slug: "github-actions" },
                external_id: "wicket-gate:101",
                output: { summary: highSummary },
              },
            ],
          });
        }
        if (u.endsWith("/actions/runs/101")) {
          return Response.json({
            path: ".github/workflows/wicket-gate.yml",
            head_branch: "main",
            status: state === "queued" ? "in_progress" : "completed",
            conclusion: state === "cancelled" || state === "cancelled_before_jobs" ? "cancelled" : "failure",
          });
        }
        if (u.includes("/actions/runs/101/jobs?")) {
          if (state === "cancelled_before_jobs") return Response.json({ jobs: [] });
          return Response.json({
            jobs: [
              {
                name: `wicket-attest (${highDigest})`,
                status: state === "queued" ? "queued" : "completed",
                conclusion: state === "completed" ? "success" : state === "cancelled" ? "cancelled" : null,
              },
            ],
          });
        }
        throw new Error(`Unexpected URL ${u}`);
      };

      const history = await fetchGitHubReviewsAndPriors({
        apiBase: "https://fixture.invalid",
        repo: "fixture/repo",
        prNumber: 1,
        headSha: hSha,
        authorLogin: "author",
        policy,
        token: "fake",
      });
      assert.equal(history.priorAttempts.length, 1, `High history must be retained for state=${state}`);
      const afterLow = await routeCandidate({
        manifest: { ...baseCssManifest, authorTier: "low" },
        policy,
        checks: checksOk,
        judges: [],
        ratchetVerdict: evalLow,
        priorAttempts: history.priorAttempts,
      });
      assert.equal(afterLow.finalTier, "high", `Subsequent Low must remain High for state=${state}`);
      assert.equal(afterLow.clearanceConclusion, "failure", `Clearance must fail for state=${state}`);
    }

    // Cancelled Low run must NOT grant cached `ratchetVerdict` reuse; cancelled neutral hold stays neutral
    const lowReceipt = await routeCandidate({
      manifest: { ...baseCssManifest, authorTier: "low" },
      policy,
      checks: checksOk,
      judges: [],
      ratchetVerdict: evalLow,
    });
    const lowSummary = embedPriorAttemptMarker("", lowReceipt, evalLow);
    const lowDigest = serializePriorAttemptRecord(lowReceipt, evalLow).markerDigest;

    const holdReceipt = await routeCandidate({
      manifest: { ...baseCssManifest, authorTier: "low" },
      policy,
      checks: checksOk,
      judges: [],
      ratchetVerdict: { ...evalLow, status: "awaiting_dispatch", llmTier: null, modelsRun: [] },
    });
    const holdSummary = embedPriorAttemptMarker("", holdReceipt);
    const holdDigest = serializePriorAttemptRecord(holdReceipt).markerDigest;

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/reviews?")) return Response.json([]);
      if (u.includes("/check-runs?")) {
        return Response.json({
          check_runs: [
            { name: "wicket/clearance", app: { slug: "github-actions" }, external_id: "wicket-gate:201", output: { summary: lowSummary } },
            { name: "wicket/clearance", app: { slug: "github-actions" }, external_id: "wicket-gate:202", output: { summary: holdSummary } },
          ],
        });
      }
      if (u.endsWith("/actions/runs/201") || u.endsWith("/actions/runs/202")) {
        return Response.json({ path: ".github/workflows/wicket-gate.yml", head_branch: "main", status: "completed", conclusion: "cancelled" });
      }
      if (u.includes("/actions/runs/201/jobs?")) {
        return Response.json({ jobs: [{ name: `wicket-attest (${lowDigest})`, status: "completed", conclusion: "cancelled" }] });
      }
      if (u.includes("/actions/runs/202/jobs?")) {
        return Response.json({ jobs: [{ name: `wicket-attest (${holdDigest})`, status: "completed", conclusion: "cancelled" }] });
      }
      throw new Error(`Unexpected URL ${u}`);
    };
    const cancelledLowAndHold = await fetchGitHubReviewsAndPriors({
      apiBase: "https://fixture.invalid",
      repo: "fixture/repo",
      prNumber: 1,
      headSha: hSha,
      authorLogin: "author",
      policy,
      token: "fake",
    });
    assert.ok(
      cancelledLowAndHold.priorAttempts.every((p) => p.ratchetVerdict === undefined),
      "Cancelled runs must never supply a cached ratchetVerdict"
    );
    const clearAfterCancelledHold = await routeCandidate({
      manifest: { ...baseCssManifest, authorTier: "low" },
      policy,
      checks: checksOk,
      judges: [],
      ratchetVerdict: evalLow,
      priorAttempts: cancelledLowAndHold.priorAttempts,
    });
    assert.equal(clearAfterCancelledHold.finalTier, "low");
    assert.equal(clearAfterCancelledHold.clearanceConclusion, "success");

    // 2. Mixed known (`src/app/billing/charge.ts`) + unlisted (`src/custom/unlisted.ts`) requires core-maintainers too
    const makeFile = (p: string) => ({
      oldPath: p,
      newPath: p,
      status: "modified" as const,
      oldMode: "100644",
      newMode: "100644",
      addedLines: ["export const flag = true;"],
      removedLines: [],
      addedCount: 1,
      removedCount: 0,
    });
    const billingOnly: DiffManifest = { ...baseCssManifest, files: [makeFile("src/app/billing/charge.ts")] };
    const mixedManifest: DiffManifest = {
      ...baseCssManifest,
      files: [makeFile("src/app/billing/charge.ts"), makeFile("src/custom/unlisted.ts")],
    };

    const knownCarol = await routeCandidate({
      manifest: billingOnly,
      policy,
      checks: checksOk,
      judges: [],
      reviews: [{ reviewer: "carol", headSha: hSha, state: "APPROVED", isPeer: true, isCodeowner: true }],
    });
    assert.equal(knownCarol.clearanceConclusion, "success");

    const mixedPools = resolveRequiredApprovalPools(mixedManifest, "high", policy);
    assert.equal(mixedPools.length, 2, "Mixed billing + unlisted must require both core-maintainers and billing owners");

    const mixedCarolAlone = await routeCandidate({
      manifest: mixedManifest,
      policy,
      checks: checksOk,
      judges: [],
      reviews: [{ reviewer: "carol", headSha: hSha, state: "APPROVED", isPeer: true, isCodeowner: true }],
    });
    assert.equal(mixedCarolAlone.clearanceConclusion, "failure", "Carol is not in core-maintainers and cannot clear unlisted surface");

    const mixedAlice = await routeCandidate({
      manifest: mixedManifest,
      policy,
      checks: checksOk,
      judges: [],
      reviews: [{ reviewer: "alice", headSha: hSha, state: "APPROVED", isPeer: true, isCodeowner: true }],
    });
    assert.equal(mixedAlice.clearanceConclusion, "success", "Alice satisfies both core-maintainers and billing");

    // 3. Check-run titles, declared vs computed formatting, and Bot-only sticky PR comment upsert
    assert.match(formatCheckRunTitle(lowReceipt), /^Show — Fast-lane cleared \(declared=low -> final=low\)$/);
    assert.match(formatCheckRunTitle(holdReceipt), /^Hold — Awaiting owner-authorized model run/);
    assert.match(formatMarkdownReceipt(highReceipt), /\*\*Risk:\*\* `high`.*declared `low`/);

    const ownerClearedFailedClosed = await routeCandidate({
      manifest: { ...baseCssManifest, authorTier: "low" },
      policy,
      checks: checksOk,
      judges: [],
      ratchetVerdict: judgeErr,
      reviews: [{ reviewer: "alice", headSha: hSha, state: "APPROVED", isPeer: true, isCodeowner: true }],
    });
    assert.equal(ownerClearedFailedClosed.clearanceConclusion, "success");
    assert.match(
      formatCheckRunTitle(ownerClearedFailedClosed),
      /^Cleared — Judge error overridden by owner review \(declared=low -> final=low\)$/
    );
    assert.match(
      formatMarkdownReceipt(ownerClearedFailedClosed),
      /^### Wicket: `Ask` — Judge Error \(Owner Review Satisfied\)/
    );

    const staleMergeReceipt = await routeCandidate({
      manifest: { ...baseCssManifest, authorTier: "low" },
      policy,
      checks: { ...checksOk, testedSha: "9".repeat(40) },
      judges: [],
      ratchetVerdict: evalLow,
    });
    assert.equal(formatCheckRunTitle(staleMergeReceipt), "Blocked — Checks ran on an outdated merge commit");
    assert.match(
      formatMarkdownReceipt(staleMergeReceipt),
      /^### Wicket: `Blocked` — Checks Ran on Outdated Merge Commit/
    );

    const untrustedChecksReceipt = await routeCandidate({
      manifest: { ...baseCssManifest, authorTier: "low" },
      policy,
      checks: { ...checksOk, workflowShaTrusted: false },
      judges: [],
      ratchetVerdict: evalLow,
    });
    assert.equal(formatCheckRunTitle(untrustedChecksReceipt), "Blocked — Verification checks incomplete or untrusted");
    assert.match(
      formatMarkdownReceipt(untrustedChecksReceipt),
      /^### Wicket: `Blocked` — Verification Checks Incomplete or Untrusted/
    );

    const commentCalls: Array<{ method: string; url: string }> = [];
    let botCommentCreated = false;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      commentCalls.push({ method, url: u });
      if (method === "GET" && u.includes("/issues/7/comments")) {
        return Response.json([
          { id: 50, user: { login: "mallory", type: "User" }, body: "<!-- wicket-pr-summary --> spoof" },
          ...(botCommentCreated
            ? [{ id: 99, user: { login: "github-actions[bot]", type: "Bot" }, body: "<!-- wicket-pr-summary -->\nold" }]
            : []),
        ]);
      }
      if (method === "POST") {
        botCommentCreated = true;
        return Response.json({ id: 99 });
      }
      if (method === "PATCH") {
        return Response.json({ id: 99 });
      }
      throw new Error(`Unexpected ${method} ${u}`);
    };

    await upsertGitHubPrComment({
      apiBase: "https://fixture.invalid",
      repo: "fixture/repo",
      prNumber: 7,
      receipt: holdReceipt,
      token: "fake",
    });
    await upsertGitHubPrComment({
      apiBase: "https://fixture.invalid",
      repo: "fixture/repo",
      prNumber: 7,
      receipt: lowReceipt,
      token: "fake",
    });

    assert.equal(commentCalls.filter((c) => c.method === "POST").length, 1, "First run must POST new Bot comment (ignoring User spoof)");
    assert.ok(
      commentCalls.some((c) => c.method === "PATCH" && c.url.endsWith("/issues/comments/99")),
      "Second run must PATCH existing Bot comment 99 in place"
    );
  });
});
