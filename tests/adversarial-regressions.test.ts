import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  buildJudgeSystemPrompt,
  buildJudgeUserPayload,
  createAnthropicJudge,
  createCommandJudge,
  createHeuristicDemoJudge,
  createOpenAiCompatJudge,
  evaluateRatchet,
  hasValidHumanApproval,
  loadPolicyFromDir,
  routeCandidate,
  type ChecksEvidence,
  type ClearanceReceipt,
  type DiffManifest,
  type JudgeInput,
  type JudgeVerdict,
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
        { reviewer: "alice", headSha: "h1", state: "CHANGES_REQUESTED" },
        { reviewer: "alice", headSha: "h0", state: "APPROVED" },
        { reviewer: "bob", headSha: "h1", state: "APPROVED" },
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
      assert.equal(hugeOpenAi.llmTier, "high");

      const hugeAnthropic = await evaluateRatchet({
        input: sampleInput,
        policy,
        judges: [createAnthropicJudge({ apiKey: "test-key", baseUrl: "http://localhost:1", model: "fake" })],
      });
      assert.equal(hugeAnthropic.status, "failed_closed");
      assert.equal(hugeAnthropic.llmTier, "high");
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

    // 7. Keyless automatic run (`--judge-result skipped`) on unjudged Low PR holds closed with zero model calls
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
    assert.equal(holdReceipt.ratchetStatus, "failed_closed");
    assert.equal(holdReceipt.clearanceConclusion, "failure");
    assert.ok(holdReceipt.reasons.includes("RATCHET_AWAITING_AUTHORIZED_DISPATCH"));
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

      // Step 3: Messages API uses Bearer sk-ant-oat01-ephemeral and NO x-api-key header
      assert.equal(calls[2]!.headers.authorization, "Bearer sk-ant-oat01-ephemeral");
      assert.equal(calls[2]!.headers["x-api-key"], undefined);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
