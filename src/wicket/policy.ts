import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isTier, type ConventionRule, type PolicySet } from "./types.ts";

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

export function loadPolicyFromDir(repoRoot: string): PolicySet {
  const policyPath = join(repoRoot, "policy", "policy.json");
  const convPath = join(repoRoot, "policy", "conventions.md");
  const domainsPath = join(repoRoot, "policy", "domains.json");
  const obligationsPath = join(repoRoot, "policy", "test-obligations.json");

  const policyRaw = readFileSync(policyPath, "utf8");
  const convRaw = readFileSync(convPath, "utf8");
  const domainsRaw = readFileSync(domainsPath, "utf8");
  const obligationsRaw = readFileSync(obligationsPath, "utf8");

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
    "policyDigest" | "conventions" | "domains" | "codeownersPools"
  >;
  const parsedDomains = JSON.parse(domainsRaw) as {
    codeownersPools: Record<string, string[]>;
    domains: PolicySet["domains"];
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
  };
}
