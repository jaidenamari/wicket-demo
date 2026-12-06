import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  isTier,
  type ChangeShape,
  type ConventionRule,
  type PolicySet,
  type ShapeTestObligation,
} from "./types.ts";

export function parseConventionsMarkdown(markdown: string): ConventionRule[] {
  const rules: ConventionRule[] = [];
  const lineRx = /^-\s+\*\*([A-Z]+-\d+)\s*\(`(low|medium|high)`\):\*\*\s*(.+)$/;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const m = lineRx.exec(rawLine.trim());
    if (m && m[1] && isTier(m[2]) && m[3]) {
      rules.push({
        id: m[1],
        tier: m[2],
        summary: m[3].trim(),
      });
    }
  }
  return rules;
}

function buildPolicySetFromRaw(raw: {
  policyRaw: string;
  convRaw: string;
  domainsRaw: string;
  obligationsRaw: string;
}): PolicySet {
  const { policyRaw, convRaw, domainsRaw, obligationsRaw } = raw;

  const digest = createHash("sha256")
    .update(policyRaw)
    .update("\0")
    .update(convRaw)
    .update("\0")
    .update(domainsRaw)
    .update("\0")
    .update(obligationsRaw)
    .digest("hex")
    .slice(0, 16);

  const parsedPolicy = JSON.parse(policyRaw) as Omit<
    PolicySet,
    "policyDigest" | "conventions" | "domains" | "codeownersPools" | "testObligations"
  >;
  const parsedDomains = JSON.parse(domainsRaw) as {
    codeownersPools: Record<string, string[]>;
    domains: PolicySet["domains"];
  };
  const parsedObligations = JSON.parse(obligationsRaw) as {
    shapes?: Partial<Record<ChangeShape, ShapeTestObligation>>;
  };

  return {
    policyDigest: digest,
    controlPlanePatterns: parsedPolicy.controlPlanePatterns,
    lowAllowlist: parsedPolicy.lowAllowlist,
    highPathPatterns: parsedPolicy.highPathPatterns,
    highLineTriggers: parsedPolicy.highLineTriggers,
    sizeThresholds: parsedPolicy.sizeThresholds,
    conventions: parseConventionsMarkdown(convRaw),
    domains: parsedDomains.domains,
    codeownersPools: parsedDomains.codeownersPools,
    testObligations: parsedObligations.shapes ?? {},
  };
}

export function loadPolicyFromDir(repoRoot: string): PolicySet {
  const policyPath = join(repoRoot, "policy", "policy.json");
  const convPath = join(repoRoot, "policy", "conventions.md");
  const domainsPath = join(repoRoot, "policy", "domains.json");
  const obligationsPath = join(repoRoot, "policy", "test-obligations.json");

  return buildPolicySetFromRaw({
    policyRaw: readFileSync(policyPath, "utf8"),
    convRaw: readFileSync(convPath, "utf8"),
    domainsRaw: readFileSync(domainsPath, "utf8"),
    obligationsRaw: readFileSync(obligationsPath, "utf8"),
  });
}

/**
 * Load policy strictly from an immutable git commit/ref (e.g. `baseSha`) via `git cat-file`,
 * ignoring any uncommitted or candidate-branch modifications in the working tree.
 */
export function loadPolicyFromGitRef(repoRoot: string, gitRef: string): PolicySet {
  const resolvedSha = execFileSync("git", ["rev-parse", "--verify", `${gitRef}^{commit}`], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();

  const readGitBlob = (relPath: string): string =>
    execFileSync("git", ["cat-file", "-p", `${resolvedSha}:${relPath}`], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 2 * 1024 * 1024,
    });

  return buildPolicySetFromRaw({
    policyRaw: readGitBlob("policy/policy.json"),
    convRaw: readGitBlob("policy/conventions.md"),
    domainsRaw: readGitBlob("policy/domains.json"),
    obligationsRaw: readGitBlob("policy/test-obligations.json"),
  });
}
