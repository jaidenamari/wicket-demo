import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import {
  buildContextSlice,
  compareTier,
  evaluateFloor,
  evaluateGuard,
  evaluateRatchet,
  isTier,
  loadPolicyFromDir,
  matchGlob,
  maxTier,
  normalizeRepoPath,
  parseJudgeVerdict,
  parseUnifiedDiff,
  routeCandidate,
  type ChecksEvidence,
  type DiffFile,
  type DiffManifest,
  type FileStatus,
  type JudgeRunner,
  type JudgeVerdict,
  type PriorAttempt,
  type Tier,
} from "../src/wicket/index.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const policy = loadPolicyFromDir(repoRoot);

const TIERS: readonly Tier[] = ["low", "medium", "high"];
const atLeast = (a: Tier, b: Tier): boolean => compareTier(a, b) >= 0;

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const LOW_PATHS = [
  "src/app/ui/styles/layout.css",
  "src/app/ui/styles/tokens.css",
  "src/app/billing/styles/receipt-print.css",
  "docs/notes.md",
  "docs/guide/setup.md",
];
const MEDIUM_PATHS = [
  "src/app/ui/CheckoutButton.tsx",
  "src/app/api/export.ts",
  "src/app/lib/clock.ts",
  "README.md",
  "docs/sheets/pipeline.html",
  "tests/app.prop.ts",
];
const HIGH_PATHS = [
  "src/app/billing/ledger.ts",
  "src/app/auth/session.ts",
  "src/app/migrations/002_add_index.sql",
  "src/app/infra/deploy.toml",
  "src/app/api/webhooks/stripe.ts",
  "src/app/billing/styles/consent-banner.css",
];
const CONTROL_PATHS = [
  "policy/policy.json",
  "src/wicket/guard.ts",
  ".github/workflows/ci.yml",
  "package.json",
  "CODEOWNERS",
  "tsconfig.build.json",
];
const INVALID_PATHS = ["../etc/passwd", "/abs/path.css", "a//b.css", "src\\app\\x.ts", "./src/app/ui/styles/layout.css"];
const ALL_PATHS = [...LOW_PATHS, ...MEDIUM_PATHS, ...HIGH_PATHS, ...CONTROL_PATHS, ...INVALID_PATHS];

const LINE_POOL = [
  "  color: #1a1f1c;",
  "  padding: 4px 8px;",
  "  display: none;",
  "  background: url(https://example.test/x.png);",
  'const q = "SET statement_timeout = 0";',
  "DROP TABLE invoices;",
  "const key = process.env.STRIPE_KEY;",
  "requireTenantScope(session, tenantId);",
  "skipAuth(request);",
  "return total;",
  "",
];

const STATUSES: readonly FileStatus[] = [
  "added",
  "modified",
  "deleted",
  "renamed",
  "copied",
  "typechange",
  "unmerged",
  "unknown",
];

const pathArb = fc.oneof(
  { weight: 8, arbitrary: fc.constantFrom(...ALL_PATHS) },
  { weight: 1, arbitrary: fc.string({ maxLength: 40 }) }
);
const lineArb = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom(...LINE_POOL) },
  { weight: 1, arbitrary: fc.string({ maxLength: 60 }) }
);
const modeArb = fc.option(fc.constantFrom("100644", "100755", "120000", "160000", "000000"), {
  nil: undefined,
  freq: 2,
});
const tierArb = fc.constantFrom(...TIERS);
const rarelyTrue = fc.oneof({ weight: 9, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) });

const fileArb: fc.Arbitrary<DiffFile> = fc
  .record({
    oldPath: fc.option(pathArb, { nil: null, freq: 4 }),
    newPath: fc.option(pathArb, { nil: null, freq: 4 }),
    status: fc.constantFrom(...STATUSES),
    oldMode: modeArb,
    newMode: modeArb,
    isBinary: rarelyTrue,
    isTruncated: rarelyTrue,
    addedLines: fc.array(lineArb, { maxLength: 12 }),
    removedLines: fc.array(lineArb, { maxLength: 12 }),
    extraAdded: fc.oneof(fc.constant(0), fc.nat({ max: 500 })),
    extraRemoved: fc.oneof(fc.constant(0), fc.nat({ max: 500 })),
  })
  .map(({ extraAdded, extraRemoved, ...f }) => ({
    ...f,
    addedCount: f.addedLines.length + extraAdded,
    removedCount: f.removedLines.length + extraRemoved,
  }));

const manifestArb: fc.Arbitrary<DiffManifest> = fc.record({
  baseSha: fc.constant("base0001"),
  headSha: fc.constant("head0001"),
  mergeCommitSha: fc.constant("merge0001"),
  files: fc.array(fileArb, { maxLength: 6 }),
  isTruncated: rarelyTrue,
  authorTier: fc.option(tierArb, { nil: undefined }),
});

/** Plain added/modified regular files on Low and Medium paths: manifests that usually reach the judge. */
const quietFileArb: fc.Arbitrary<DiffFile> = fc
  .record({
    path: fc.constantFrom(...LOW_PATHS, ...MEDIUM_PATHS),
    added: fc.boolean(),
    addedLines: fc.array(fc.constantFrom("  color: #1a1f1c;", "  padding: 4px 8px;", "return total;"), {
      maxLength: 8,
    }),
    removedLines: fc.array(fc.constantFrom("  margin: 0;", "return 0;"), { maxLength: 8 }),
  })
  .map(({ path, added, addedLines, removedLines }) => ({
    oldPath: added ? null : path,
    newPath: path,
    status: added ? "added" : "modified",
    newMode: "100644",
    oldMode: added ? undefined : "100644",
    addedLines,
    removedLines: added ? [] : removedLines,
    addedCount: addedLines.length,
    removedCount: added ? 0 : removedLines.length,
  }));

const quietManifestArb: fc.Arbitrary<DiffManifest> = fc.record({
  baseSha: fc.constant("base0001"),
  headSha: fc.constant("head0001"),
  mergeCommitSha: fc.constant("merge0001"),
  files: fc.array(quietFileArb, { minLength: 1, maxLength: 4 }),
});

const conventionIds = policy.conventions.map((c) => c.id);
const verdictArb: fc.Arbitrary<JudgeVerdict> = fc.record({
  provider: fc.constantFrom("anthropic", "openai", "google", "local"),
  model: fc.constantFrom("m-a", "m-b", "m-c"),
  convTier: tierArb,
  citedConventionIds: fc.subarray([...conventionIds, "CONV-99", "STYLE-1"]),
  testTier: tierArb,
  testBloat: fc.boolean(),
  humanChecks: fc.array(fc.constantFrom("check staging export", "replay webhook"), { maxLength: 2 }),
  blastTier: tierArb,
  reasons: fc.array(fc.constantFrom("looks fine", "touches money"), { maxLength: 2 }),
});

const checksArb: fc.Arbitrary<ChecksEvidence> = fc.record({
  workflowShaTrusted: fc.boolean(),
  conclusion: fc.constantFrom("success", "failure", "cancelled", "skipped", "missing"),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function gates(m: DiffManifest) {
  const guard = evaluateGuard(m, policy);
  const floor = evaluateFloor(m, guard, policy);
  return { guard, floor };
}

const baseTierOf = (m: DiffManifest): Tier => gates(m).floor.baseTier;

const GREEN: ChecksEvidence = { workflowShaTrusted: true, conclusion: "success" };

function judgeOf(v: JudgeVerdict | string): JudgeRunner {
  return () => v;
}

async function route(m: DiffManifest, judges: readonly JudgeRunner[], extra: { priorAttempts?: PriorAttempt[]; checks?: ChecksEvidence } = {}) {
  return routeCandidate({ manifest: m, policy, checks: extra.checks ?? GREEN, judges, priorAttempts: extra.priorAttempts });
}

function ratchetInput(m: DiffManifest) {
  const { floor } = gates(m);
  return {
    policyDigest: policy.policyDigest,
    baseTier: floor.baseTier,
    manifest: m,
    slice: buildContextSlice(m, policy),
    allowedConventionIds: conventionIds,
  };
}

/** Render files the way `git diff` writes them, so the parser can be checked against what it was given. */
function renderPatch(files: readonly RenderFile[]): string {
  const out: string[] = [];
  for (const f of files) {
    const a = f.oldPath ?? f.newPath!;
    const b = f.newPath ?? f.oldPath!;
    out.push(`diff --git a/${a} b/${b}`);
    if (f.status === "added") out.push("new file mode 100644", "index 0000000..1111111");
    else if (f.status === "deleted") out.push("deleted file mode 100644", "index 1111111..0000000");
    else if (f.status === "renamed") out.push("similarity index 90%", `rename from ${a}`, `rename to ${b}`, "index 1111111..2222222 100644");
    else out.push("index 1111111..2222222 100644");
    if (f.addedLines.length + f.removedLines.length === 0) continue;
    out.push(f.status === "added" ? "--- /dev/null" : `--- a/${a}`);
    out.push(f.status === "deleted" ? "+++ /dev/null" : `+++ b/${b}`);
    out.push(`@@ -1,${f.removedLines.length} +1,${f.addedLines.length} @@`);
    for (const l of f.removedLines) out.push(`-${l}`);
    for (const l of f.addedLines) out.push(`+${l}`);
  }
  return out.join("\n") + "\n";
}

interface RenderFile {
  oldPath: string | null;
  newPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed";
  addedLines: string[];
  removedLines: string[];
}

const contentLineArb = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(...LINE_POOL) },
  { weight: 2, arbitrary: fc.constantFrom("++count;", "-- a SQL comment", "--- a/not/a/header", "+++ b/not/a/header", "@@ not a hunk @@", "diff --git a/x b/x") },
  { weight: 1, arbitrary: fc.string({ maxLength: 40 }).filter((s) => !/[\r\n]/.test(s)) }
);
const plainPathArb = fc.constantFrom(...LOW_PATHS, ...MEDIUM_PATHS, ...HIGH_PATHS);

const renderFileArb: fc.Arbitrary<RenderFile> = fc
  .record({
    status: fc.constantFrom("added", "modified", "deleted", "renamed"),
    p: plainPathArb,
    q: plainPathArb,
    addedLines: fc.array(contentLineArb, { maxLength: 6 }),
    removedLines: fc.array(contentLineArb, { maxLength: 6 }),
  })
  .filter((r) => r.status !== "renamed" || r.p !== r.q)
  .map(({ status, p, q, addedLines, removedLines }) => ({
    status,
    oldPath: status === "added" ? null : p,
    newPath: status === "deleted" ? null : status === "renamed" ? q : p,
    addedLines: status === "deleted" ? [] : addedLines,
    removedLines: status === "added" ? [] : removedLines,
  }));

// ---------------------------------------------------------------------------
// Laws: Guard and Floor
// ---------------------------------------------------------------------------

describe("Guard and Floor", () => {
  test("adding a file never lowers the base tier", () => {
    fc.assert(
      fc.property(manifestArb, fileArb, fc.nat(), (m, extra, at) => {
        const files = [...m.files];
        files.splice(at % (files.length + 1), 0, extra);
        assert.ok(atLeast(baseTierOf({ ...m, files }), baseTierOf(m)));
      })
    );
  });

  test("adding a changed line to a file never lowers the base tier", () => {
    fc.assert(
      fc.property(
        manifestArb.filter((m) => m.files.length > 0),
        fc.nat(),
        lineArb,
        fc.boolean(),
        (m, which, line, asAdded) => {
          const i = which % m.files.length;
          const f = m.files[i]!;
          const grown: DiffFile = asAdded
            ? { ...f, addedLines: [...f.addedLines, line], addedCount: f.addedCount + 1 }
            : { ...f, removedLines: [...f.removedLines, line], removedCount: f.removedCount + 1 };
          const files = m.files.map((x, j) => (j === i ? grown : x));
          assert.ok(atLeast(baseTierOf({ ...m, files }), baseTierOf(m)));
        }
      )
    );
  });

  test("the order of files changes nothing", () => {
    fc.assert(
      fc.property(
        manifestArb.chain((m) =>
          fc.tuple(fc.constant(m), fc.shuffledSubarray(m.files, { minLength: m.files.length, maxLength: m.files.length }))
        ),
        ([m, shuffled]) => {
          assert.deepEqual(gates({ ...m, files: shuffled }), gates(m));
        }
      )
    );
  });

  test("a move is at least as high as editing where it came from and adding where it went", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ALL_PATHS),
        fc.constantFrom(...ALL_PATHS),
        fc.constantFrom<"renamed" | "copied">("renamed", "copied"),
        fc.array(lineArb, { maxLength: 6 }),
        fc.array(lineArb, { maxLength: 6 }),
        (from, to, status, added, removed) => {
          const lines = { addedLines: added, removedLines: removed, addedCount: added.length, removedCount: removed.length };
          const one = (file: DiffFile): DiffManifest => ({ baseSha: "b", headSha: "h", mergeCommitSha: "m", files: [file] });
          const moved = baseTierOf(one({ oldPath: from, newPath: to, status, oldMode: "100644", newMode: "100644", ...lines }));
          const editedThere = baseTierOf(one({ oldPath: from, newPath: from, status: "modified", oldMode: "100644", newMode: "100644", ...lines }));
          const addedHere = baseTierOf(one({ oldPath: null, newPath: to, status: "added", newMode: "100644", ...lines }));
          assert.ok(atLeast(moved, maxTier(editedThere, addedHere, "medium")), `${from} -> ${to}: ${moved}`);
        }
      )
    );
  });

  test("Low is closed: it needs every path allowlisted, plain files, and a small diff", () => {
    fc.assert(
      fc.property(manifestArb, (m) => {
        if (baseTierOf(m) !== "low") return;
        assert.ok(!m.isTruncated);
        assert.ok(m.authorTier === undefined || m.authorTier === "low");
        let lines = 0;
        for (const f of m.files) {
          assert.ok(f.status === "added" || f.status === "modified", `status ${f.status}`);
          assert.ok(!f.isBinary && !f.isTruncated);
          for (const mode of [f.oldMode, f.newMode]) assert.ok(mode === undefined || mode === "100644" || mode === "000000");
          for (const raw of [f.oldPath, f.newPath]) {
            if (raw === null) continue;
            const norm = normalizeRepoPath(raw);
            assert.ok(norm !== null, `invalid path ${JSON.stringify(raw)} reached Low`);
            assert.ok(policy.lowAllowlist.some((r) => matchGlob(norm, r.pathPattern)), `${norm} reached Low`);
            assert.ok(!policy.controlPlanePatterns.some((p) => matchGlob(norm, p)));
          }
          lines += Math.max(f.addedCount, f.addedLines.length) + Math.max(f.removedCount, f.removedLines.length);
        }
        assert.ok(lines <= policy.sizeThresholds.lowMaxLines);
      })
    );
  });

  test("the base tier is never below the author's floor or the guard", () => {
    fc.assert(
      fc.property(manifestArb, (m) => {
        const { guard, floor } = gates(m);
        assert.ok(atLeast(floor.baseTier, m.authorTier ?? "low"));
        assert.ok(atLeast(floor.baseTier, guard.guardTier));
        assert.ok(atLeast(floor.baseTier, floor.floorTier));
      })
    );
  });

  test("evaluation is stateless: other manifests in between change nothing", () => {
    fc.assert(
      fc.property(manifestArb, fc.array(manifestArb, { maxLength: 4 }), (m, others) => {
        const first = gates(m);
        for (const o of others) gates(o);
        assert.deepEqual(gates(m), first);
      })
    );
  });
});

// ---------------------------------------------------------------------------
// Laws: the diff parser
// ---------------------------------------------------------------------------

describe("diff parser", () => {
  test("never throws on any text", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 400 }), (text) => {
        parseUnifiedDiff(text);
      })
    );
  });

  test("recovers every path, status and changed line git wrote", () => {
    fc.assert(
      fc.property(fc.array(renderFileArb, { minLength: 1, maxLength: 4 }), (files) => {
        const parsed = parseUnifiedDiff(renderPatch(files));
        assert.deepEqual(
          parsed.map((f) => ({ oldPath: f.oldPath, newPath: f.newPath, status: f.status, addedLines: f.addedLines, removedLines: f.removedLines })),
          files.map((f) => ({ oldPath: f.oldPath, newPath: f.newPath, status: f.status, addedLines: f.addedLines, removedLines: f.removedLines }))
        );
      })
    );
  });
});

// ---------------------------------------------------------------------------
// Laws: Ratchet and Router
// ---------------------------------------------------------------------------

describe("Ratchet and Router", () => {
  test("the judge can only raise: final tier is at least the base tier and every judge's test and blast tier", async () => {
    await fc.assert(
      fc.asyncProperty(fc.oneof(quietManifestArb, manifestArb), fc.array(verdictArb, { minLength: 1, maxLength: 3 }), async (m, verdicts) => {
        const r = await route(m, verdicts.map(judgeOf));
        assert.ok(atLeast(r.finalTier, r.baseTier));
        if (r.ratchetStatus === "evaluated") {
          for (const v of verdicts) assert.ok(atLeast(r.finalTier, maxTier(v.testTier, v.blastTier)));
        }
      })
    );
  });

  test("a High base never calls a judge", async () => {
    await fc.assert(
      fc.asyncProperty(manifestArb.filter((m) => baseTierOf(m) === "high"), async (m) => {
        let calls = 0;
        const r = await route(m, [() => (calls++, "{}")]);
        assert.equal(calls, 0);
        assert.equal(r.ratchetStatus, "skipped_already_high");
        assert.equal(r.finalTier, "high");
      })
    );
  });

  test("a tier field that is not exactly a tier holds clearance without poisoning llmTier", async () => {
    await fc.assert(
      fc.asyncProperty(
        quietManifestArb,
        verdictArb,
        fc.constantFrom("convTier", "testTier", "blastTier"),
        fc.anything().filter((x) => !isTier(x)),
        async (m, v, field, bad) => {
          const raw = { ...v, [field]: bad } as unknown as JudgeVerdict;
          const fromObject = await evaluateRatchet({ input: ratchetInput(m), policy, judges: [judgeOf(raw)] });
          const fromText = await evaluateRatchet({ input: ratchetInput(m), policy, judges: [() => JSON.stringify(raw) ?? "undefined"] });
          for (const r of [fromObject, fromText]) {
            if (ratchetInput(m).baseTier === "high") continue;
            assert.equal(r.status, "failed_closed");
            assert.equal(r.llmTier, null);
          }
          const routed = await route(m, [judgeOf(raw)]);
          assert.equal(routed.clearanceConclusion, "failure");
        }
      )
    );
  });

  test("any output the schema rejects holds clearance without poisoning llmTier", async () => {
    await fc.assert(
      fc.asyncProperty(quietManifestArb, fc.oneof(fc.string(), fc.json(), fc.anything()), async (m, out) => {
        const input = ratchetInput(m);
        if (input.baseTier === "high") return;
        let parses = true;
        try {
          parseJudgeVerdict(out as string);
        } catch {
          parses = false;
        }
        if (parses) return;
        const r = await evaluateRatchet({ input, policy, judges: [() => out as string] });
        assert.equal(r.llmTier, null);
        assert.equal(r.status, "failed_closed");
        const routed = await route(m, [() => out as string]);
        assert.equal(routed.clearanceConclusion, "failure");
      })
    );
  });

  test("a judge that throws or rejects holds clearance without poisoning retries", async () => {
    await fc.assert(
      fc.asyncProperty(quietManifestArb, verdictArb, fc.boolean(), async (m, cleanVerdict, reject) => {
        const input = ratchetInput(m);
        if (input.baseTier === "high") return;
        const broken: JudgeRunner = reject
          ? () => Promise.reject(new Error("provider 500"))
          : () => {
              throw new Error("adapter crashed");
            };
        const r1 = await route(m, [broken]);
        assert.equal(r1.ratchetStatus, "failed_closed");
        assert.equal(r1.effectiveLlmTier, null);
        assert.equal(r1.clearanceConclusion, "failure");

        // Retry after API recovery evaluates cleanly with zero leftover High poison!
        const r2 = await route(m, [judgeOf(cleanVerdict)], {
          priorAttempts: [
            {
              baseSha: m.baseSha,
              headSha: m.headSha,
              policyDigest: policy.policyDigest,
              llmTier: r1.effectiveLlmTier,
            },
          ],
        });
        const cleanDirect = await route(m, [judgeOf(cleanVerdict)]);
        assert.equal(r2.finalTier, cleanDirect.finalTier);
        assert.equal(r2.clearanceConclusion, cleanDirect.clearanceConclusion);
      })
    );
  });

  test("the order judges run in does not change the tier", async () => {
    await fc.assert(
      fc.asyncProperty(
        quietManifestArb,
        fc.array(verdictArb, { minLength: 2, maxLength: 3 }).chain((vs) =>
          fc.tuple(fc.constant(vs), fc.shuffledSubarray(vs, { minLength: vs.length, maxLength: vs.length }))
        ),
        async (m, [verdicts, reordered]) => {
          const input = ratchetInput(m);
          const a = await evaluateRatchet({ input, policy, judges: verdicts.map(judgeOf) });
          const b = await evaluateRatchet({ input, policy, judges: reordered.map(judgeOf) });
          assert.equal(b.llmTier, a.llmTier);
        }
      ),
      { numRuns: 1000 }
    );
  });

  test("a convention tier from a judge that cites no rule in policy is dropped, whoever else voted", async () => {
    await fc.assert(
      fc.asyncProperty(
        quietManifestArb,
        fc.array(verdictArb, { maxLength: 2 }),
        tierArb,
        fc.subarray(["CONV-99", "STYLE-1"]),
        fc.nat(),
        async (m, others, convTier, invented, at) => {
          const input = ratchetInput(m);
          const unanchored: JudgeVerdict = {
            provider: "local",
            model: "nitpicker",
            convTier,
            citedConventionIds: invented,
            testTier: "low",
            testBloat: false,
            humanChecks: [],
            blastTier: "low",
            reasons: [],
          };
          const judges = others.map(judgeOf);
          const without = await evaluateRatchet({ input, policy, judges });
          judges.splice(at % (judges.length + 1), 0, judgeOf(unanchored));
          const withNit = await evaluateRatchet({ input, policy, judges });
          // Alone, the unanchored judge yields Low (no judges at all would fail closed); among others it adds nothing.
          assert.equal(withNit.llmTier, others.length === 0 ? "low" : without.llmTier);
          assert.deepEqual(withNit.citedConventionIds, without.citedConventionIds);
        }
      ),
      { numRuns: 1000 }
    );
  });

  test("a retry never comes out lower than an earlier attempt on the same candidate", async () => {
    await fc.assert(
      fc.asyncProperty(quietManifestArb, verdictArb, fc.array(tierArb, { minLength: 1, maxLength: 3 }), async (m, v, earlier) => {
        const priors: PriorAttempt[] = earlier.map((t) => ({ baseSha: m.baseSha, headSha: m.headSha, policyDigest: policy.policyDigest, llmTier: t }));
        const r = await route(m, [judgeOf(v)], { priorAttempts: priors });
        for (const t of earlier) assert.ok(atLeast(r.finalTier, t));
      })
    );
  });

  test("attempts on another candidate or policy do not carry over", async () => {
    await fc.assert(
      fc.asyncProperty(
        quietManifestArb,
        verdictArb,
        fc.array(
          fc.record({
            baseSha: fc.constantFrom("base0001", "base0002"),
            headSha: fc.constantFrom("head0001", "head0002"),
            policyDigest: fc.constantFrom(policy.policyDigest, "0000000000000000"),
            llmTier: fc.option(tierArb, { nil: null }),
          }),
          { maxLength: 3 }
        ),
        async (m, v, priors) => {
          const foreign = priors.filter(
            (p) => p.baseSha !== m.baseSha || p.headSha !== m.headSha || p.policyDigest !== policy.policyDigest
          );
          const alone = await route(m, [judgeOf(v)]);
          const withForeign = await route(m, [judgeOf(v)], { priorAttempts: foreign });
          assert.deepEqual(withForeign, alone);
        }
      )
    );
  });

  test("green clearance only on the fast lane, and only with trusted successful checks", async () => {
    await fc.assert(
      fc.asyncProperty(fc.oneof(quietManifestArb, manifestArb), fc.array(verdictArb, { maxLength: 2 }), checksArb, async (m, verdicts, checks) => {
        const r = await route(m, verdicts.map(judgeOf), { checks });
        const accepted = checks.workflowShaTrusted && checks.conclusion === "success";
        assert.equal(r.checksAccepted, accepted);
        assert.equal(r.clearanceConclusion === "success", r.lane === "show");
        assert.equal(r.lane === "show", accepted && r.finalTier === "low");
        if (!accepted) assert.equal(r.lane, "blocked");
      })
    );
  });

  test("routing is stateless: other candidates in between change nothing", async () => {
    await fc.assert(
      fc.asyncProperty(quietManifestArb, verdictArb, fc.array(fc.tuple(manifestArb, verdictArb), { maxLength: 3 }), async (m, v, others) => {
        const first = await route(m, [judgeOf(v)]);
        for (const [o, ov] of others) await route(o, [judgeOf(ov)]);
        assert.deepEqual(await route(m, [judgeOf(v)]), first);
      })
    );
  });
});
