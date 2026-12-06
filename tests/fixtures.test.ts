import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  loadPolicyFromDir,
  parseUnifiedDiff,
  routeCandidate,
  type ChecksEvidence,
  type ClearanceReceipt,
  type JudgeRunner,
  type JudgeVerdict,
  type Tier,
} from "../src/wicket/index.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixturesDir = join(repoRoot, "fixtures");

type JudgeSpec =
  | { tiers: Tier }
  | { verdict: Partial<JudgeVerdict> }
  | { raw: string }
  | { hang: true };

type Expectation = Partial<ClearanceReceipt> & {
  reasonPrefixes?: string[];
  judgeCalls?: number;
};

interface FixtureCase {
  name: string;
  patch: string;
  checks?: ChecksEvidence;
  judges: JudgeSpec[];
  timeoutMs?: number;
  expect: Expectation;
}

interface CaseFile {
  baseSha: string;
  fixtures: { id: string; cases: FixtureCase[] }[];
}

const caseFile = JSON.parse(readFileSync(join(fixturesDir, "cases.json"), "utf8")) as CaseFile;
const policy = loadPolicyFromDir(repoRoot);

function fixtureVerdict(overrides: Partial<JudgeVerdict>): JudgeVerdict {
  return {
    provider: "fixture",
    model: "stand-in",
    convTier: "low",
    citedConventionIds: [],
    testTier: "low",
    testBloat: false,
    humanChecks: [],
    blastTier: "low",
    reasons: [],
    ...overrides,
  };
}

function buildJudges(specs: readonly JudgeSpec[]): { judges: JudgeRunner[]; calls: () => number } {
  let calls = 0;
  const judges = specs.map((spec): JudgeRunner => {
    return () => {
      calls += 1;
      if ("hang" in spec) return new Promise<never>(() => {});
      if ("raw" in spec) return spec.raw;
      if ("tiers" in spec) {
        return fixtureVerdict({ convTier: spec.tiers, testTier: spec.tiers, blastTier: spec.tiers });
      }
      return fixtureVerdict(spec.verdict);
    };
  });
  return { judges, calls: () => calls };
}

describe("fixture patches apply to their base commit", () => {
  test("every patch applies cleanly", (t) => {
    const index = join(mkdtempSync(join(tmpdir(), "wicket-fixtures-")), "index");
    t.after(() => rmSync(dirname(index), { recursive: true, force: true }));
    const env = { ...process.env, GIT_INDEX_FILE: index };
    execFileSync("git", ["read-tree", caseFile.baseSha], { cwd: repoRoot, env });
    const patches = new Set(caseFile.fixtures.flatMap((f) => f.cases.map((c) => c.patch)));
    for (const patch of patches) {
      execFileSync("git", ["apply", "--cached", "--check", join(fixturesDir, patch)], {
        cwd: repoRoot,
        env,
        stdio: ["ignore", "ignore", "pipe"],
      });
    }
  });
});

for (const fixture of caseFile.fixtures) {
  describe(fixture.id, () => {
    for (const c of fixture.cases) {
      test(c.name, async () => {
        const files = parseUnifiedDiff(readFileSync(join(fixturesDir, c.patch), "utf8"));
        assert.ok(files.length > 0, `${c.patch} parsed to no files`);
        const { judges, calls } = buildJudges(c.judges);
        const receipt = await routeCandidate({
          manifest: {
            baseSha: caseFile.baseSha,
            headSha: `head-of-${fixture.id}`,
            mergeCommitSha: `merge-of-${fixture.id}`,
            files,
          },
          policy,
          checks: c.checks ?? { workflowShaTrusted: true, conclusion: "success" },
          judges,
          timeoutMs: c.timeoutMs,
        });

        const { matchedRuleIds, reasonPrefixes, judgeCalls, ...exact } = c.expect;
        for (const [field, want] of Object.entries(exact)) {
          assert.deepEqual(receipt[field as keyof ClearanceReceipt], want, `receipt.${field}`);
        }
        for (const id of matchedRuleIds ?? []) {
          assert.ok(receipt.matchedRuleIds.includes(id), `matchedRuleIds lacks ${id}: ${receipt.matchedRuleIds}`);
        }
        for (const prefix of reasonPrefixes ?? []) {
          assert.ok(
            receipt.reasons.some((r) => r.startsWith(prefix)),
            `no reason begins ${prefix}: ${JSON.stringify(receipt.reasons)}`
          );
        }
        if (judgeCalls !== undefined) assert.equal(calls(), judgeCalls, "judge calls");
      });
    }
  });
}
