import { evaluateFloor } from "./floor.ts";
import { matchGlob, normalizeRepoPath } from "./glob.ts";
import { evaluateGuard } from "./guard.ts";
import { evaluateRatchet } from "./ratchet.ts";
import { buildContextSlice } from "./slicer.ts";
import {
  isTier,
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

/**
 * Compute per-domain / per-surface required approval pools for a candidate diff:
 * - For `low`: returns `[]` (no human review required).
 * - For `medium`: each touched domain in `policy.domains` requires an approval from its configured peer
 *   pool (`peers`, plus `fallback` when `< 2`); control-plane or unlisted paths require `core-maintainers`.
 * - For `high`: each touched domain requires an approval from an owner of THAT domain (`(peers ∪ fallback) ∩ allCodeowners ∪ coreMaintainers`),
 *   so an owner of an unrelated domain (e.g. `auth`-only `dave` on a `billing` PR) cannot clear `High`!
 * Both `ClearanceReceipt.reviewerPool` and `hasValidHumanApproval` use this exact pool list.
 */
export function resolveRequiredApprovalPools(
  manifest: DiffManifest,
  finalTier: Tier,
  policy: PolicySet
): Array<ReadonlySet<string>> {
  if (finalTier === "low") return [];

  const coreMaintainers = policy.codeownersPools["@wicket-demo/core-maintainers"] ?? [];
  const allCodeowners = new Set<string>(Object.values(policy.codeownersPools).flat());

  const normPaths = manifest.files
    .flatMap((f) => [f.oldPath, f.newPath])
    .filter((p): p is string => p !== null)
    .map((p) => normalizeRepoPath(p))
    .filter((p): p is string => p !== null);

  const pools: Array<ReadonlySet<string>> = [];
  const domainEntries = Object.values(policy.domains);

  const hasInvalidPath = manifest.files.some(
    (f) =>
      (f.oldPath !== null && normalizeRepoPath(f.oldPath) === null) ||
      (f.newPath !== null && normalizeRepoPath(f.newPath) === null)
  );
  const touchesControlPlane = normPaths.some((p) =>
    policy.controlPlanePatterns.some((pat) => matchGlob(p, pat))
  );
  const touchesUnlistedSurface = normPaths.some(
    (p) =>
      !policy.controlPlanePatterns.some((pat) => matchGlob(p, pat)) &&
      !domainEntries.some((d) => d.paths.some((pat) => matchGlob(p, pat)))
  );

  if ((touchesControlPlane || touchesUnlistedSurface || hasInvalidPath) && coreMaintainers.length > 0) {
    pools.push(new Set(coreMaintainers));
  }

  for (const domain of domainEntries) {
    if (normPaths.some((p) => domain.paths.some((pat) => matchGlob(p, pat)))) {
      if (finalTier === "medium") {
        const peerPool = new Set<string>(domain.peers);
        if (peerPool.size < 2) {
          for (const fb of domain.fallback) peerPool.add(fb);
        }
        pools.push(peerPool);
      } else {
        const domainOwnerPool = new Set<string>(coreMaintainers);
        for (const candidate of [...domain.peers, ...domain.fallback]) {
          if (allCodeowners.has(candidate)) {
            domainOwnerPool.add(candidate);
          }
        }
        pools.push(domainOwnerPool);
      }
    }
  }

  if (pools.length === 0) {
    pools.push(new Set(coreMaintainers));
  }

  return pools;
}

function unionSortedPools(pools: ReadonlyArray<ReadonlySet<string>>): string[] {
  const out = new Set<string>();
  for (const p of pools) {
    for (const member of p) out.add(member);
  }
  return Array.from(out).sort();
}

function resolveAllTrustedReviewers(policy: PolicySet): {
  peers: Set<string>;
  owners: Set<string>;
} {
  const owners = new Set<string>(Object.values(policy.codeownersPools).flat());
  const peers = new Set<string>(owners);
  for (const domain of Object.values(policy.domains)) {
    for (const p of domain.peers) peers.add(p);
    for (const fb of domain.fallback) peers.add(fb);
  }
  return { peers, owners };
}

/**
 * Reduce chronological review events on a PR into whether Ask human review requirements are satisfied
 * on the exact current `headSha`:
 * - Excludes bots, author self-approvals, and unrelated public accounts outside configured peer/owner pools.
 * - Ignores stale-SHA approvals so they can never overwrite an active CHANGES_REQUESTED objection.
 * - Blocks whenever any configured repository peer/owner has an active CHANGES_REQUESTED objection.
 * - Enforces that EVERY required domain/owner pool for the PR has at least one current-head approval.
 */
export function hasValidHumanApproval(options: {
  headSha: string;
  finalTier: Tier;
  reviews: readonly HumanApproval[];
  requiredPools?: ReadonlyArray<ReadonlySet<string>>;
  allTrustedPeers?: ReadonlySet<string>;
  allTrustedOwners?: ReadonlySet<string>;
}): boolean {
  const { headSha, finalTier, reviews, requiredPools, allTrustedPeers, allTrustedOwners } = options;
  if (finalTier === "low") return true;

  const latestByReviewer = new Map<
    string,
    { state: "APPROVED" | "CHANGES_REQUESTED" | "DISMISSED"; isPeer: boolean; isCodeowner: boolean }
  >();

  for (const rev of reviews) {
    if (rev.isBot || rev.isAuthor) continue;
    if (rev.state === "COMMENTED") continue;

    const isOwner = allTrustedOwners
      ? allTrustedOwners.has(rev.reviewer) && rev.isCodeowner !== false
      : Boolean(rev.isCodeowner);
    const isPeer = allTrustedPeers
      ? (allTrustedPeers.has(rev.reviewer) && rev.isPeer !== false) || isOwner
      : Boolean(rev.isPeer) || isOwner;

    if (!isPeer && !isOwner) {
      continue;
    }

    if (rev.state === "APPROVED" && rev.headSha !== headSha) {
      continue;
    }

    latestByReviewer.set(rev.reviewer, {
      state: rev.state,
      isPeer,
      isCodeowner: isOwner,
    });
  }

  for (const entry of latestByReviewer.values()) {
    if (entry.state === "CHANGES_REQUESTED") {
      return false;
    }
  }

  if (requiredPools && requiredPools.length > 0) {
    return requiredPools.every((pool) => {
      for (const member of pool) {
        const entry = latestByReviewer.get(member);
        if (!entry || entry.state !== "APPROVED") continue;
        if (finalTier === "high" && !entry.isCodeowner) continue;
        if (finalTier === "medium" && !entry.isPeer) continue;
        return true;
      }
      return false;
    });
  }

  let hasPeerApproval = false;
  let hasOwnerApproval = false;
  for (const entry of latestByReviewer.values()) {
    if (entry.state === "APPROVED") {
      if (entry.isPeer) hasPeerApproval = true;
      if (entry.isCodeowner) hasOwnerApproval = true;
    }
  }

  return finalTier === "high" ? hasOwnerApproval : hasPeerApproval;
}

function validateSuppliedRatchetVerdict(
  verdict: RatchetVerdict,
  manifest: DiffManifest,
  policy: PolicySet,
  computedBaseTier: Tier
): RatchetVerdict {
  const failClosed = (reason: string): RatchetVerdict => ({
    status: "failed_closed",
    llmTier: null,
    modelsRun: [],
    citedConventionIds: [],
    testBloat: false,
    humanChecks: [],
    reasons: [`RATCHET_FAIL_CLOSED:${reason}`],
    baseSha: manifest.baseSha,
    headSha: manifest.headSha,
    mergeCommitSha: manifest.mergeCommitSha,
    policyDigest: policy.policyDigest,
    baseTier: computedBaseTier,
  });

  if (
    verdict.baseSha !== manifest.baseSha ||
    verdict.headSha !== manifest.headSha ||
    verdict.mergeCommitSha !== manifest.mergeCommitSha ||
    verdict.policyDigest !== policy.policyDigest ||
    verdict.baseTier !== computedBaseTier
  ) {
    return failClosed("verdict_envelope_mismatch");
  }

  if (verdict.status === "skipped_already_high") {
    if (computedBaseTier !== "high" || verdict.llmTier !== null) {
      return failClosed("invalid_skipped_already_high");
    }
  } else if (verdict.status === "awaiting_dispatch") {
    if (computedBaseTier === "high" || verdict.llmTier !== null) {
      return failClosed("invalid_awaiting_dispatch");
    }
  } else if (verdict.status === "failed_closed") {
    if (verdict.llmTier !== null && !isTier(verdict.llmTier)) {
      return failClosed("invalid_failed_closed_tier");
    }
  } else if (verdict.status === "evaluated") {
    if (computedBaseTier === "high" || !isTier(verdict.llmTier)) {
      return failClosed("invalid_evaluated_verdict");
    }
  } else {
    return failClosed("unknown_ratchet_status");
  }

  return verdict;
}

/**
 * Clearance Router: computes baseTier, invokes Ratchet when baseTier < High (or validates a candidate-bound
 * `ratchetVerdict` envelope from the isolated judge job), enforces sticky retry maximum over real judgments,
 * verifies candidate-bound Checks evidence, and emits a candidate-bound ClearanceReceipt.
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

  const ratchet = ratchetVerdict
    ? validateSuppliedRatchetVerdict(ratchetVerdict, manifest, policy, floor.baseTier)
    : await evaluateRatchet({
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
      });

  // Sticky anti-grade-shopping across real evaluated/failed attempts on the same (baseSha, headSha, policyDigest).
  // First unpaid `awaiting_dispatch` hold has `llmTier: null` (neutral), while a refresh after High inherits `High`.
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
    (checks.testedSha === undefined || checks.testedSha === manifest.mergeCommitSha) &&
    (checks.testedBaseSha === undefined || checks.testedBaseSha === manifest.baseSha) &&
    (checks.testedHeadSha === undefined || checks.testedHeadSha === manifest.headSha);

  const checksAccepted =
    checks.workflowShaTrusted === true &&
    checks.conclusion === "success" &&
    shaMatchesCandidate;

  const awaitingAuthorizedJudgment = ratchet.status === "awaiting_dispatch";
  const judgeFailed = ratchet.status === "failed_closed";

  let lane: Lane;
  if (!checksAccepted) {
    lane = "blocked";
  } else if (awaitingAuthorizedJudgment || judgeFailed) {
    lane = "ask-owner";
  } else if (finalTier === "low") {
    lane = "show";
  } else if (finalTier === "medium") {
    lane = "ask-peer";
  } else {
    lane = "ask-owner";
  }

  const poolTier: Tier = awaitingAuthorizedJudgment || judgeFailed ? "high" : finalTier;
  const requiredPools = resolveRequiredApprovalPools(manifest, poolTier, policy);
  const reviewerPool = unionSortedPools(requiredPools);
  const trusted = resolveAllTrustedReviewers(policy);

  const askApproved =
    checksAccepted &&
    !awaitingAuthorizedJudgment &&
    lane !== "show" &&
    hasValidHumanApproval({
      headSha: manifest.headSha,
      finalTier: poolTier,
      reviews,
      requiredPools,
      allTrustedPeers: trusted.peers,
      allTrustedOwners: trusted.owners,
    });

  const clearanceConclusion: "success" | "failure" =
    checksAccepted && !awaitingAuthorizedJudgment && (lane === "show" || askApproved)
      ? "success"
      : "failure";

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
    authorTier: manifest.authorTier ?? null,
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
    reviewerPool,
    reasons,
  };
}
