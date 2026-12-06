import type { ClearanceReceipt } from "./types.ts";

/**
 * Concise single-line check-run status title distinguishing:
 * - broken application checks vs. outdated merge SHAs,
 * - gate/model fail-closed errors,
 * - deliberate unpaid holds (`awaiting_dispatch`) and human review holds (`ask-peer` / `ask-owner`),
 * - fast-lane or human-approved clearances.
 */
export function formatCheckRunTitle(receipt: ClearanceReceipt): string {
  const declared = receipt.authorTier ?? "none";

  if (!receipt.checksAccepted) {
    if (receipt.reasons.includes("CHECKS_NOT_ACCEPTED:failure")) {
      return "Blocked — Application verification checks failed";
    }
    if (receipt.reasons.includes("CHECKS_NOT_ACCEPTED:sha_mismatch")) {
      return "Blocked — Checks ran on an outdated merge commit";
    }
    return "Blocked — Verification checks incomplete or untrusted";
  }

  if (receipt.ratchetStatus === "awaiting_dispatch") {
    return `Hold — Awaiting owner-authorized model run (declared=${declared}, base=${receipt.baseTier})`;
  }

  if (receipt.ratchetStatus === "failed_closed") {
    if (receipt.clearanceConclusion === "success") {
      return `Cleared — Judge error overridden by owner review (declared=${declared} -> final=${receipt.finalTier})`;
    }
    return `Hold — Judge error; retry run or owner override (declared=${declared}, base=${receipt.baseTier})`;
  }

  if (receipt.clearanceConclusion === "success") {
    if (receipt.lane === "show") {
      return `Show — Fast-lane cleared (declared=${declared} -> final=low)`;
    }
    const role = receipt.lane === "ask-owner" ? "owner" : "peer";
    return `Cleared — Required ${role} review satisfied (declared=${declared} -> final=${receipt.finalTier})`;
  }

  if (receipt.lane === "ask-owner") {
    return `Hold — CODEOWNERS / domain owner review required (declared=${declared} -> final=high)`;
  }
  return `Hold — Domain peer review required (declared=${declared} -> final=medium)`;
}

/**
 * Render a concise, consistent Markdown receipt for PR comments and check-run summaries,
 * keeping author-declared risk explicitly separate from Wicket's computed risk.
 * All untrusted fields in ClearanceReceipt are already stripped of HTML/newlines.
 */
export function formatMarkdownReceipt(receipt: ClearanceReceipt): string {
  const heading =
    !receipt.checksAccepted
      ? receipt.reasons.includes("CHECKS_NOT_ACCEPTED:failure")
        ? "### Wicket: `Blocked` — Application Verification Failed"
        : receipt.reasons.includes("CHECKS_NOT_ACCEPTED:sha_mismatch")
          ? "### Wicket: `Blocked` — Checks Ran on Outdated Merge Commit"
          : "### Wicket: `Blocked` — Verification Checks Incomplete or Untrusted"
      : receipt.ratchetStatus === "awaiting_dispatch"
        ? "### Wicket: `Hold` — Awaiting Authorized Model Run"
        : receipt.ratchetStatus === "failed_closed"
          ? receipt.clearanceConclusion === "success"
            ? "### Wicket: `Ask` — Judge Error (Owner Review Satisfied)"
            : "### Wicket: `Hold` — Judge Error (Retry Run or Owner Override)"
          : receipt.lane === "show"
            ? "### Wicket: `Show` — Fast-Lane Clearance"
            : receipt.lane === "ask-peer"
              ? `### Wicket: \`Ask\` — Peer Review ${receipt.clearanceConclusion === "success" ? "Satisfied" : "Required"}`
              : `### Wicket: \`Ask\` — Owner Review ${receipt.clearanceConclusion === "success" ? "Satisfied" : "Required"}`;

  const declared = receipt.authorTier ?? "none";
  const modelsSuffix =
    receipt.modelsRun.length > 0
      ? `, models=${receipt.modelsRun.map((m) => `\`${m}\``).join("+")}`
      : "";

  const lines: string[] = [
    heading,
    `- **Candidate:** \`${receipt.headSha.slice(0, 12)}\` on base \`${receipt.baseSha.slice(0, 12)}\` (merge \`${receipt.mergeCommitSha.slice(0, 12)}\`, policy \`${receipt.policyDigest}\`)`,
    `- **Declared vs. Computed Risk:** \`declared=${declared}\` | \`guard=${receipt.guardTier}\` · \`floor=${receipt.floorTier}\` · \`ratchet=${receipt.effectiveLlmTier ?? receipt.ratchetStatus}\` -> **\`final=${receipt.finalTier}\`** (\`checks=${receipt.checksAccepted ? "pass" : "fail"}\`${modelsSuffix})`,
  ];

  const ruleTags = [...receipt.citedConventionIds, ...receipt.matchedRuleIds].filter(
    (id) => !id.startsWith("AUTHOR_FLOOR_")
  );
  if (ruleTags.length > 0) {
    lines.push(`- **Matched rules:** ${ruleTags.slice(0, 8).map((t) => `\`${t}\``).join(", ")}`);
  }

  const notableReasons = receipt.reasons.filter(
    (r) => r.startsWith("[") || r.startsWith("RATCHET_FAIL_CLOSED:")
  );
  if (notableReasons.length > 0) {
    lines.push(`- **Judge notes:** ${notableReasons.slice(0, 3).join("; ")}`);
  }

  if (receipt.humanChecks.length > 0) {
    lines.push(`- **Verify manually:** ${receipt.humanChecks.slice(0, 3).join("; ")}`);
  }

  if (receipt.ratchetStatus === "awaiting_dispatch" && receipt.checksAccepted) {
    lines.push(
      "- **Next step:** Run `wicket-gate` (`workflow_dispatch` on `main`) with this PR number and head SHA to authorize model evaluation."
    );
  } else if (receipt.reviewerPool.length > 0 && receipt.lane !== "show") {
    lines.push(`- **Eligible reviewers:** ${receipt.reviewerPool.map((p) => `@${p}`).join(", ")}`);
  }

  return lines.join("\n");
}
