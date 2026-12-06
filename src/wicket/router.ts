import { evaluateFloor } from "./floor.ts";
import { matchGlob, normalizeRepoPath } from "./glob.ts";
import { evaluateGuard } from "./guard.ts";
import { evaluateRatchet } from "./ratchet.ts";
import { buildContextSlice } from "./slicer.ts";
import {
  maxTier,
  type AnyJudge,
  type ChecksEvidence,
  type ClearanceReceipt,
  type DiffManifest,
  type HumanApproval,
  type Lane,
  type PolicySet,
  type PriorAttempt,
  type Tier,
} from "./types.ts";

function resolveReviewerPool(manifest: DiffManifest, finalTier: Tier, policy: PolicySet): string[] {
  if (finalTier === "low") return [];

  const pool = new Set<string>();
  const normPaths = manifest.files
    .flatMap((f) => [f.oldPath, f.newPath])
    .filter((p): p is string => p !== null)
    .map((p) => normalizeRepoPath(p))
    .filter((p): p is string => p !== null);

  for (const domain of Object.values(policy.domains)) {
    if (normPaths.some((p) => domain.paths.some((pat) => matchGlob(p, pat)))) {
      for (const peer of domain.peers) pool.add(peer);
      if (pool.size < 2) {
        for (const fb of domain.fallback) pool.add(fb);
      }
    }
  }

  if (finalTier === "high" || pool.size === 0) {
    for (const member of policy.codeownersPools["@wicket-demo/core-maintainers"] ?? []) {
      pool.add(member);
    }
  }

  return Array.from(pool).sort();
}

/**
 * Reduce chronological review events on a PR into whether Ask human review requirements are satisfied
 * on the exact current `headSha` (excluding bots, author self-approvals, stale-SHA reviews, and blocking
 * whenever any reviewer's latest effective state is CHANGES_REQUESTED).
 */
export function hasValidHumanApproval(options: {
  headSha: string;
  finalTier: Tier;
  reviews: readonly HumanApproval[];
}): boolean {
  const { headSha, finalTier, reviews } = options;
  if (finalTier === "low") return true;

  // Reduce chronological events to latest non-COMMENTED state per eligible human reviewer.
  const latestByReviewer = new Map<
    string,
    { state: "APPROVED" | "CHANGES_REQUESTED" | "DISMISSED"; isCodeowner: boolean }
  >();

  for (const rev of reviews) {
    if (rev.isBot || rev.isAuthor) continue;
    if (rev.state === "COMMENTED") continue;
    // Only approvals on the exact current headSha count; CHANGES_REQUESTED blocks across SHAs until re-reviewed!
    if (rev.state === "APPROVED" && rev.headSha !== headSha) {
      latestByReviewer.set(rev.reviewer, { state: "DISMISSED", isCodeowner: Boolean(rev.isCodeowner) });
      continue;
    }
    latestByReviewer.set(rev.reviewer, {
      state: rev.state,
      isCodeowner: Boolean(rev.isCodeowner),
    });
  }

  let hasPeerApproval = false;
  let hasOwnerApproval = false;

  for (const entry of latestByReviewer.values()) {
    if (entry.state === "CHANGES_REQUESTED") {
      return false;
    }
    if (entry.state === "APPROVED") {
      hasPeerApproval = true;
      if (entry.isCodeowner) hasOwnerApproval = true;
    }
  }

  return finalTier === "high" ? hasOwnerApproval : hasPeerApproval;
}

/**
 * Clearance Router: computes baseTier, invokes Ratchet when baseTier < High, enforces sticky retry maximum,
 * verifies positive Checks evidence, and emits a candidate-bound ClearanceReceipt.
 */
export async function routeCandidate(options: {
  manifest: DiffManifest;
  policy: PolicySet;
  checks: ChecksEvidence;
  judges: readonly AnyJudge[];
  priorAttempts?: readonly PriorAttempt[];
  reviews?: readonly HumanApproval[];
  timeoutMs?: number;
}): Promise<ClearanceReceipt> {
  const { manifest, policy, checks, judges, priorAttempts = [], reviews = [], timeoutMs } = options;

  const guard = evaluateGuard(manifest, policy);
  const floor = evaluateFloor(manifest, guard, policy);
  const slice = buildContextSlice(manifest, policy);

  const ratchet = await evaluateRatchet({
    input: {
      policyDigest: policy.policyDigest,
      baseTier: floor.baseTier,
      manifest,
      slice,
      allowedConventionIds: policy.conventions.map((c) => c.id),
    },
    policy,
    judges,
    timeoutMs,
  });

  // Sticky anti-grade-shopping across attempts on the exact same (baseSha, headSha, policyDigest).
  let effectiveLlmTier: Tier | null = ratchet.llmTier;
  for (const prev of priorAttempts) {
    if (
      prev.baseSha === manifest.baseSha &&
      prev.headSha === manifest.headSha &&
      prev.policyDigest === policy.policyDigest &&
      prev.llmTier !== null
    ) {
      effectiveLlmTier =
        effectiveLlmTier === null ? prev.llmTier : maxTier(effectiveLlmTier, prev.llmTier);
    }
  }

  const finalTier =
    effectiveLlmTier === null ? floor.baseTier : maxTier(floor.baseTier, effectiveLlmTier);

  const checksAccepted = checks.workflowShaTrusted === true && checks.conclusion === "success";

  let lane: Lane;
  if (!checksAccepted) {
    lane = "blocked";
  } else if (finalTier === "low") {
    lane = "show";
  } else if (finalTier === "medium") {
    lane = "ask-peer";
  } else {
    lane = "ask-owner";
  }

  // Failed/missing/untrusted Checks ALWAYS produce failure, even if human CODEOWNERS approved!
  const askApproved =
    checksAccepted &&
    lane !== "show" &&
    hasValidHumanApproval({ headSha: manifest.headSha, finalTier, reviews });

  const clearanceConclusion: "success" | "failure" =
    checksAccepted && (lane === "show" || askApproved) ? "success" : "failure";

  const reasons = Array.from(
    new Set([
      ...guard.reasons,
      ...floor.reasons,
      ...ratchet.reasons,
      ...(!checksAccepted ? [`CHECKS_NOT_ACCEPTED:${checks.conclusion}`] : []),
    ])
  ).sort();

  return {
    schemaVersion: 1,
    baseSha: manifest.baseSha,
    headSha: manifest.headSha,
    mergeCommitSha: manifest.mergeCommitSha,
    policyDigest: policy.policyDigest,
    guardTier: guard.guardTier,
    floorTier: floor.floorTier,
    baseTier: floor.baseTier,
    ratchetStatus: ratchet.status,
    currentLlmTier: ratchet.llmTier,
    effectiveLlmTier,
    finalTier,
    checksAccepted,
    lane,
    clearanceConclusion,
    matchedRuleIds: floor.matchedRuleIds,
    citedConventionIds: ratchet.citedConventionIds,
    humanChecks: ratchet.humanChecks,
    reviewerPool: resolveReviewerPool(manifest, finalTier, policy),
    reasons,
  };
}
