import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { maxTier, type JudgeInput, type JudgeRunner, type JudgeVerdict, type Tier } from "../types.ts";

/**
 * Deterministic offline judge adapter (runnable both in-process and via stdin -> stdout subprocess)
 * so demos and local runs inspect conventions, test bloat, and stateful test obligations with zero API keys.
 */
export function createHeuristicDemoJudge(modelName = "rule-backed-v1"): JudgeRunner {
  return (input: JudgeInput): JudgeVerdict => {
    const cited = new Set<string>();
    const humanChecks: string[] = [];
    const reasons: string[] = [];

    let convTier: Tier = "low";
    let testTier: Tier = "low";
    let blastTier: Tier = "low";

    const allAdded = input.manifest.files.flatMap((f) =>
      f.addedLines.map((line) => ({ path: f.newPath ?? f.oldPath ?? "", line }))
    );

    // Repo-anchored convention checks (CONV-01..CONV-05)
    if (allAdded.some(({ line }) => /\bMath\.round\s*\([^)]*\*\s*0\.0\d+/.test(line))) {
      cited.add("CONV-01");
      convTier = maxTier(convTier, "medium");
      reasons.push("CONV-01: floating-point multiplication detected on currency path");
    }
    if (
      allAdded.some(
        ({ path, line }) =>
          path.startsWith("src/app/api/") && /\bSELECT\b[\s\S]*\bFROM\b/i.test(line)
      )
    ) {
      cited.add("CONV-04");
      convTier = maxTier(convTier, "medium");
      reasons.push("CONV-04: raw SQL string embedded directly in API handler");
    }
    if (allAdded.some(({ line }) => /catch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(line))) {
      cited.add("CONV-05");
      convTier = maxTier(convTier, "high");
      reasons.push("CONV-05: empty catch block swallows runtime error");
    }

    // Test fit & anti-bloat check
    const testBloat =
      (input.slice.mockSignalCount > 2 &&
        input.slice.mockSignalCount > input.slice.assertionSignalCount) ||
      (input.slice.prodChangedLines > 0 && input.slice.testToCodeRatio > 3.5);

    if (testBloat) {
      testTier = maxTier(testTier, "medium");
      reasons.push("Mock-heavy or >3.5x test:code ratio detected; verify tests assert behavior rather than mock calls");
    }

    if (
      input.slice.shapes.includes("C_stateful_workflow") &&
      input.slice.testChangedLines === 0
    ) {
      testTier = maxTier(testTier, "medium");
      humanChecks.push(
        "Verify happy-path and cross-tenant/error-state behavior on touched stateful workflow (no automated test diff present)"
      );
    }

    if (input.slice.shapes.includes("D_irreversible")) {
      blastTier = maxTier(blastTier, "high");
      humanChecks.push(
        "Verify migration lock/timeout safety and rollback path on N-1 deployment"
      );
    }

    return {
      provider: "wicket-local",
      model: modelName,
      convTier,
      citedConventionIds: Array.from(cited).sort(),
      testTier,
      testBloat,
      humanChecks,
      blastTier,
      reasons,
    };
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const raw = readFileSync(0, "utf8");
  const input = JSON.parse(raw) as JudgeInput;
  const judge = createHeuristicDemoJudge(process.argv[2] ?? "subprocess-v1");
  Promise.resolve(judge(input))
    .then((out) => {
      process.stdout.write((typeof out === "string" ? out : JSON.stringify(out)) + "\n");
    })
    .catch((err: unknown) => {
      process.stderr.write(String(err) + "\n");
      process.exit(1);
    });
}
