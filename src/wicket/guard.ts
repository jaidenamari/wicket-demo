import { matchesAnyGlob, normalizeRepoPath } from "./glob.ts";
import { maxTier, type DiffManifest, type GuardVerdict, type PolicySet, type Tier } from "./types.ts";

const REGULAR_FILE_MODE = "100644";

function isDisallowedMode(mode: string | undefined): boolean {
  if (mode === undefined || mode === "000000" || mode === REGULAR_FILE_MODE) {
    return false;
  }
  return true; // Rejects symlinks (120000), submodules (160000), executable bits (100755), etc.
}

/**
 * Control-plane, move/mode, symlink/submodule, binary, and truncation guard.
 * Pure, stateless, order-invariant, and monotone under file/line additions.
 */
export function evaluateGuard(manifest: DiffManifest, policy: PolicySet): GuardVerdict {
  let tier: Tier = "low";
  const touchedControlPlane = new Set<string>();
  const reasons = new Set<string>();

  if (manifest.isTruncated) {
    tier = maxTier(tier, "high");
    reasons.add("GUARD_MANIFEST_TRUNCATED");
  }

  for (const file of manifest.files) {
    if (file.isTruncated) {
      tier = maxTier(tier, "high");
      reasons.add("GUARD_FILE_TRUNCATED");
    }
    if (file.isBinary) {
      tier = maxTier(tier, "high");
      reasons.add("GUARD_BINARY_DIFF");
    }
    if (file.status === "typechange" || file.status === "unmerged" || file.status === "unknown") {
      tier = maxTier(tier, "high");
      reasons.add(`GUARD_UNSAFE_STATUS:${file.status}`);
    }
    if (isDisallowedMode(file.oldMode) || isDisallowedMode(file.newMode)) {
      tier = maxTier(tier, "high");
      reasons.add("GUARD_NON_REGULAR_MODE");
    }
    if (
      file.oldMode &&
      file.newMode &&
      file.oldMode !== "000000" &&
      file.newMode !== "000000" &&
      file.oldMode !== file.newMode
    ) {
      tier = maxTier(tier, "high");
      reasons.add("GUARD_MODE_CHANGED");
    }

    const rawCandidates = [file.oldPath, file.newPath].filter((p): p is string => p !== null);
    if (rawCandidates.length === 0) {
      tier = maxTier(tier, "high");
      reasons.add("GUARD_MISSING_PATH");
      continue;
    }

    for (const raw of rawCandidates) {
      const norm = normalizeRepoPath(raw);
      if (norm === null) {
        tier = maxTier(tier, "high");
        reasons.add("GUARD_INVALID_PATH");
        continue;
      }
      if (matchesAnyGlob(norm, policy.controlPlanePatterns)) {
        tier = maxTier(tier, "high");
        touchedControlPlane.add(norm);
        reasons.add(`GUARD_CONTROL_PLANE:${norm}`);
      }
    }
  }

  return {
    guardTier: tier,
    touchedControlPlane: Array.from(touchedControlPlane).sort(),
    reasons: Array.from(reasons).sort(),
  };
}
