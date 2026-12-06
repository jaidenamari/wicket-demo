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
  type RatchetVerdict,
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
 * on the exact current `headSha` (excluding bots, author self-approvals, ignoring stale-SHA approvals so
 * they can never overwrite an active objection, and blocking whenever any reviewer's latest effective state
 * is CHANGES_REQUESTED).
 */
export function hasValidHumanApproval(options: {
  headSha: string;
  finalTier: Tier;
  reviews: readonly HumanApproval[];
}): boolean {
  const { headSha, finalTier, reviews } = options;
  if (finalTier === "low") return true;

  const latestByReviewer = new Map<
    string,
    { state: "APPROVED" | "CHANGES_REQUESTED" | "DISMISSED"; isCodeowner: boolean }
  >();

  for (const rev of reviews) {
    if (rev.isBot || rev.isAuthor) continue;
    if (rev.state === "COMMENTED") continue;
    // Ignore stale approvals from older commits; never let a stale approval overwrite an active CHANGES_REQUESTED!
    if (rev.state === "APPROVED" && rev.headSha !== headSha) {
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
 * Clearance Router: computes baseTier, invokes Ratchet when baseTier < High (or consumes a pre-evaluated
 * trusted `ratchetVerdict` from the isolated judge job), enforces sticky retry maximum, verifies candidate-bound
 * Checks evidence, and emits a candidate-bound ClearanceReceipt.
 */
export async function routeCandidate(options: {
  manifest: DiffManifest;
  policy: PolicySet;
  checks: ChecksEvidence;
  judges: readonly AnyJudge[];
  ratchetVerdict?: RatchetVerdict;
  priorAttempts?: readonly PriorAttempt[];
  reviews?: readonly HumanApproval[];
  timeoutMs?: number;
}): Promise<ClearanceReceipt> {
  const {
    manifest,
    policy,
    checks,
    judges,
    ratchetVerdict,
    priorAttempts = [],
    reviews = [],
    timeoutMs,
  } = options;

  const guard = evaluateGuard(manifest, policy);
  const floor = evaluateFloor(manifest, guard, policy);
  const slice = buildContextSlice(manifest, policy);

  const ratchet =
    ratchetVerdict ??
    (await evaluateRatchet({
      input: {
        policyDigest: policy.policyDigest,
        baseTier: floor.baseTier,
        manifest,
        slice,
        allowedConventionIds: policy.conventions.map((c) => c.id),
        conventions: policy.conventions,
        testObligations: policy.testObligations,
      },
      policy,
      judges,
      timeoutMs,
    }));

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

  const shaMatchesCandidate =
    checks.testedSha === undefined || checks.testedSha === manifest.mergeCommitSha;
  const checksAccepted =
    checks.workflowShaTrusted === true &&
    checks.conclusion === "success" &&
    shaMatchesCandidate;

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

  // Failed/missing/untrusted/mismatched-SHA Checks ALWAYS produce failure, even if human CODEOWNERS approved!
  const askApproved =
    checksAccepted &&
    lane !== "show" &&
    hasValidHumanApproval({ headSha: manifest.headSha, finalTier, reviews });

  const clearanceConclusion: "success" | "failure" =
    checksAccepted && (lane === "show" || askApproved) ? "success" : "failure";

  const checkFailureTag = !checksAccepted
    ? !shaMatchesCandidate
      ? "CHECKS_NOT_ACCEPTED:sha_mismatch"
      : `CHECKS_NOT_ACCEPTED:${checks.conclusion}`
    : null;

  const reasons = Array.from(
    new Set([
      ...guard.reasons,
      ...floor.reasons,
      ...ratchet.reasons,
      ...(checkFailureTag ? [checkFailureTag] : []),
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
    modelsRun: ratchet.modelsRun,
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
