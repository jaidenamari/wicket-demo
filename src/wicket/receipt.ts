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

function shortModelName(modelSpec: string): string {
  const idx = modelSpec.indexOf("/");
  return idx >= 0 ? modelSpec.slice(idx + 1) : modelSpec;
}

function selectSalientRules(receipt: ClearanceReceipt): string[] {
  const guardRules = receipt.reasons.filter((r) => r.startsWith("GUARD_"));
  const raw = [...receipt.citedConventionIds, ...guardRules, ...receipt.matchedRuleIds].filter(
    (id) => !id.startsWith("AUTHOR_FLOOR_")
  );
  const deduped = [...new Set(raw)];
  if (receipt.finalTier === "high") {
    const highOnly = deduped.filter(
      (id) => id !== "UNLISTED_PATH_DEFAULT_MEDIUM" && !id.startsWith("LOW_")
    );
    if (highOnly.length > 0) return highOnly.slice(0, 6);
  } else if (receipt.finalTier === "medium") {
    const medOnly = deduped.filter((id) => !id.startsWith("LOW_"));
    if (medOnly.length > 0) return medOnly.slice(0, 6);
  }
  return deduped.slice(0, 6);
}

function formatReviewerList(pool: readonly string[]): string {
  return pool.map((p) => `\`${p}\``).join(", ");
}

/**
 * Render a concise, human-first Markdown summary for PR comments and check-run summaries:
 * - Scales verbosity to outcome (`Show` and `Blocked` stay 2 lines with zero model essays).
 * - Filters out dominated floor rules and avoids pinging random GitHub handles via `@`.
 * - Tucks commit/policy provenance hashes into a single collapsed `<details>` line.
 */
export function formatMarkdownReceipt(receipt: ClearanceReceipt): string {
  const shortHead = receipt.headSha.slice(0, 7);
  const shortBase = receipt.baseSha.slice(0, 7);
  const shortMerge = receipt.mergeCommitSha.slice(0, 7);
  const detailsFooter = `<details><summary>Receipt</summary><code>${shortHead}</code> on <code>${shortBase}</code> · merge <code>${shortMerge}</code> · policy <code>${receipt.policyDigest}</code></details>`;

  if (!receipt.checksAccepted) {
    const [heading, guidance] = receipt.reasons.includes("CHECKS_NOT_ACCEPTED:failure")
      ? [
          "### Wicket: `Blocked` — Application Verification Failed",
          `Verification checks failed on merge commit \`${shortMerge}\` · Fix failing tests before review.`,
        ]
      : receipt.reasons.includes("CHECKS_NOT_ACCEPTED:sha_mismatch")
        ? [
            "### Wicket: `Blocked` — Checks Ran on Outdated Merge Commit",
            "Checks have not yet completed on the current merge commit · Wait for `wicket-checks` to finish.",
          ]
        : [
            "### Wicket: `Blocked` — Verification Checks Incomplete or Untrusted",
            "Trusted `wicket-checks` run has not passed yet · Wait for checks to finish before review.",
          ];
    return `${heading}\n${guidance}\n\n${detailsFooter}`;
  }

  const declared = receipt.authorTier ?? "none";
  const rules = selectSalientRules(receipt);
  const rulesInline = rules.map((r) => `\`${r}\``).join(", ");
  const models = receipt.modelsRun.map((m) => `\`${shortModelName(m)}\``).join(", ");

  if (receipt.ratchetStatus === "awaiting_dispatch") {
    const matchedSuffix = rulesInline ? ` · **Matched:** ${rulesInline}` : "";
    return [
      "### Wicket: `Hold` — Awaiting Authorized Model Run",
      `**Base risk:** \`${receipt.baseTier}\` *(declared \`${declared}\`)* · **Checks:** passed${matchedSuffix}`,
      "- **Next step:** Authorize `wicket-gate` on `main` to run the model check.",
      "",
      detailsFooter,
    ].join("\n");
  }

  if (receipt.ratchetStatus === "failed_closed") {
    if (receipt.clearanceConclusion === "success") {
      return [
        "### Wicket: `Ask` — Judge Error (Owner Review Satisfied)",
        `**Risk:** \`${receipt.finalTier}\` *(declared \`${declared}\`)* · **Checks:** passed · Cleared by owner approval on \`${shortHead}\`.`,
        "",
        detailsFooter,
      ].join("\n");
    }
    const failNote = receipt.reasons
      .find((r) => r.startsWith("RATCHET_FAIL_CLOSED:"))
      ?.replace(/^RATCHET_FAIL_CLOSED:/, "")
      .trim();
    const reviewers =
      receipt.reviewerPool.length > 0 ? ` (${formatReviewerList(receipt.reviewerPool)})` : "";
    return [
      "### Wicket: `Hold` — Judge Error (Retry Run or Owner Override)",
      `**Base risk:** \`${receipt.baseTier}\` *(declared \`${declared}\`)* · **Checks:** passed${failNote ? ` · \`${failNote}\`` : ""}`,
      `- **Next step:** Re-run \`wicket-gate\` or approve as an owner${reviewers} to unlock merge.`,
      "",
      detailsFooter,
    ].join("\n");
  }

  if (receipt.lane === "show") {
    const clearedBy = [rulesInline, models].filter(Boolean).join(", ");
    return [
      "### Wicket: `Show` — Ready to Merge",
      `**Risk:** \`low\` *(declared \`${declared}\`)* · **Checks:** passed${clearedBy ? ` · **Cleared by:** ${clearedBy}` : ""}`,
      "",
      detailsFooter,
    ].join("\n");
  }

  const roleLabel = receipt.lane === "ask-owner" ? "Owner" : "Peer";
  const roleLower = receipt.lane === "ask-owner" ? "owner" : "peer";

  if (receipt.clearanceConclusion === "success") {
    const matchedSuffix = rulesInline ? ` · **Matched:** ${rulesInline}` : "";
    return [
      `### Wicket: \`Ask\` — ${roleLabel} Review Satisfied`,
      `**Risk:** \`${receipt.finalTier}\` *(declared \`${declared}\`)* · **Checks:** passed${matchedSuffix}`,
      `Required ${roleLower} approval recorded on \`${shortHead}\` — ready to merge.`,
      "",
      detailsFooter,
    ].join("\n");
  }

  const originNote =
    receipt.effectiveLlmTier && receipt.effectiveLlmTier !== receipt.baseTier
      ? `\`${receipt.baseTier}\` floor → raised by ${models || "model"}`
      : receipt.ratchetStatus === "skipped_already_high"
        ? "fixed rule, model skipped"
        : models || "policy";

  const lines: string[] = [
    `### Wicket: \`Ask\` — ${roleLabel} Review Required`,
    `**Risk:** \`${receipt.finalTier}\` *(declared \`${declared}\` · ${originNote})* · **Checks:** passed`,
  ];

  if (rulesInline) {
    lines.push(`- **Matched:** ${rulesInline}`);
  }

  const strippedFindings = receipt.reasons
    .filter((r) => r.startsWith("["))
    .map((r) => r.replace(/^\[[^\]]+\]\s*/, "").trim())
    .filter(Boolean);
  if (strippedFindings.length > 0) {
    lines.push(`- **Finding:** ${strippedFindings[0]}`);
  }

  if (receipt.humanChecks.length > 0) {
    lines.push(`- **Verify:** ${receipt.humanChecks[0]}`);
  }

  const reviewers =
    receipt.reviewerPool.length > 0 ? ` (${formatReviewerList(receipt.reviewerPool)})` : "";
  lines.push(
    `- **Next step:** Approve this PR as an eligible ${roleLower}${reviewers} — \`wicket/clearance\` clears automatically on approval.`
  );
  lines.push("", detailsFooter);

  return lines.join("\n");
}
