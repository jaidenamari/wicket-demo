import type { ClearanceReceipt } from "./types.ts";

/**
 * Render a <= 6-line human-readable Markdown brief for PR comments / check-run summaries.
 * All untrusted fields in ClearanceReceipt are already stripped of HTML/newlines.
 */
export function formatMarkdownReceipt(receipt: ClearanceReceipt): string {
  const heading =
    receipt.lane === "show"
      ? "### Wicket: `Show` (Fast-Lane Clearance)"
      : receipt.lane === "ask-peer"
        ? "### Wicket: `Ask` (Peer Review Required)"
        : receipt.lane === "ask-owner"
          ? "### Wicket: `Ask` (CODEOWNERS / Domain Owner Required)"
          : "### Wicket: `Blocked` (Required Verification Failed)";

  const modelsSuffix =
    receipt.modelsRun.length > 0
      ? `, models=${receipt.modelsRun.map((m) => `\`${m}\``).join("+")}`
      : "";

  const lines: string[] = [
    heading,
    `- **Candidate:** \`${receipt.headSha.slice(0, 12)}\` on base \`${receipt.baseSha.slice(0, 12)}\` (merge \`${receipt.mergeCommitSha.slice(0, 12)}\`, policy \`${receipt.policyDigest}\`)`,
    `- **Ratchet:** \`guard=${receipt.guardTier}\` · \`floor=${receipt.floorTier}\` · \`ratchet=${receipt.effectiveLlmTier ?? receipt.ratchetStatus}\` -> **\`final=${receipt.finalTier}\`** (\`checks=${receipt.checksAccepted ? "pass" : "fail"}\`${modelsSuffix})`,
  ];

  if (receipt.citedConventionIds.length > 0 || receipt.matchedRuleIds.length > 0) {
    const tags = [...receipt.citedConventionIds, ...receipt.matchedRuleIds].slice(0, 8);
    lines.push(`- **Rules:** ${tags.map((t) => `\`${t}\``).join(", ")}`);
  }

  if (receipt.humanChecks.length > 0) {
    lines.push(`- **Verify manually:** ${receipt.humanChecks.slice(0, 3).join("; ")}`);
  }

  if (receipt.reviewerPool.length > 0 && receipt.lane !== "show") {
    lines.push(`- **Reviewer pool:** ${receipt.reviewerPool.map((p) => `@${p}`).join(", ")}`);
  }

  return lines.join("\n");
}
