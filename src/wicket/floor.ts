import { matchGlob, normalizeRepoPath } from "./glob.ts";
import {
  maxTier,
  type DiffFile,
  type DiffManifest,
  type FloorVerdict,
  type GuardVerdict,
  type PolicySet,
  type Tier,
} from "./types.ts";

/**
 * Strict, per-line monotone CSS subset check for constrained Low stylesheet surfaces.
 * Rejects CSS backslash escapes (`dis\70 lay`), multi-line split comments/declarations (`display:\nnone;`),
 * `@`-rules, `url(...)`, and any CSS property not in `allowedProps` (or `--*` custom properties).
 * Because every added line is checked independently, adding lines can never lower a file's tier.
 */
export function isAllowedLowCssLine(line: string, allowedProps: ReadonlySet<string>): boolean {
  if (line.includes("\\")) return false;

  // Strip well-formed single-line /* ... */ comments; reject unclosed or stray comment delimiters.
  const withoutComments = line.replace(/\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\//g, " ");
  if (withoutComments.includes("/*") || withoutComments.includes("*/")) return false;

  const trimmed = withoutComments.trim();
  if (trimmed === "" || trimmed === "}") return true;

  if (trimmed.includes("@")) return false;
  if (/\b(url|expression|image-set)\s*\(/i.test(trimmed)) return false;

  // 1. Selector block header ending in `{` (no `;`, no `}`, single trailing `{`).
  if (
    /^[a-zA-Z0-9_.\-#\s>+~,:[\]="'()]+\{$/.test(trimmed) &&
    !trimmed.includes(";") &&
    !trimmed.includes("}") &&
    (trimmed.match(/\{/g) ?? []).length === 1
  ) {
    return true;
  }

  const checkPropAndVal = (prop: string, val: string): boolean => {
    const cleanVal = val.trim();
    if (cleanVal.length === 0 || /[{}<>\\;]/.test(cleanVal)) return false;
    if (prop.startsWith("--")) {
      return /^--[a-zA-Z0-9-]+$/.test(prop);
    }
    return allowedProps.has(prop.toLowerCase());
  };

  // 2. Complete single-line declaration: `property: value;`
  const declMatch = /^(--[a-zA-Z0-9-]+|[a-zA-Z-]+)\s*:\s*([^;{}]+);$/.exec(trimmed);
  if (declMatch && declMatch[1] !== undefined && declMatch[2] !== undefined) {
    return checkPropAndVal(declMatch[1], declMatch[2]);
  }

  // 3. Complete single-line rule block: `selector { property: value; }`
  const inlineRuleMatch =
    /^[a-zA-Z0-9_.\-#\s>+~,:[\]="'()]+\{\s*(--[a-zA-Z0-9-]+|[a-zA-Z-]+)\s*:\s*([^;{}]+);\s*\}$/.exec(
      trimmed
    );
  if (inlineRuleMatch && inlineRuleMatch[1] !== undefined && inlineRuleMatch[2] !== undefined) {
    return checkPropAndVal(inlineRuleMatch[1], inlineRuleMatch[2]);
  }

  return false;
}

function evaluateSingleFileFloor(
  file: DiffFile,
  policy: PolicySet,
  matchedRuleIds: Set<string>,
  reasons: Set<string>
): Tier {
  let fileTier: Tier = "low";

  const rawPaths = [file.oldPath, file.newPath].filter((p): p is string => p !== null);
  if (rawPaths.length === 0) {
    reasons.add("FLOOR_EMPTY_FILE_PATHS");
    return "high";
  }

  const normalizedPaths: string[] = [];
  for (const raw of rawPaths) {
    const norm = normalizeRepoPath(raw);
    if (norm === null) {
      reasons.add("FLOOR_INVALID_PATH");
      return "high";
    }
    normalizedPaths.push(norm);
  }

  // Only plain added or modified files can remain in Low; deletions, renames, or copies require at least Medium.
  if (file.status !== "added" && file.status !== "modified") {
    fileTier = maxTier(fileTier, "medium");
    matchedRuleIds.add(`STATUS_${file.status.toUpperCase()}`);
  }

  // 1. Check High path deny-list across BOTH oldPath and newPath (catches moves out of protected directories).
  for (const norm of normalizedPaths) {
    for (const highRule of policy.highPathPatterns) {
      if (matchGlob(norm, highRule.pathPattern)) {
        fileTier = maxTier(fileTier, "high");
        matchedRuleIds.add(highRule.id);
      }
    }
  }

  // 2. Check explicit Low allowlist across every path touched by this file entry.
  //    Combine ALL matching Low rules (order-invariant intersection of constraints).
  for (const norm of normalizedPaths) {
    const lowMatches = policy.lowAllowlist.filter((rule) => matchGlob(norm, rule.pathPattern));
    if (lowMatches.length === 0) {
      fileTier = maxTier(fileTier, "medium");
      matchedRuleIds.add("UNLISTED_PATH_DEFAULT_MEDIUM");
    } else {
      for (const lowMatch of lowMatches) {
        matchedRuleIds.add(lowMatch.id);
        if (lowMatch.allowedCssProperties) {
          const allowedSet = new Set(lowMatch.allowedCssProperties.map((p) => p.toLowerCase()));
          if (file.addedLines.some((line) => !isAllowedLowCssLine(line, allowedSet))) {
            fileTier = maxTier(fileTier, "medium");
            matchedRuleIds.add(`${lowMatch.id}_DISALLOWED_CSS_SYNTAX`);
          }
        }
        if (lowMatch.forbidAddedLinePatterns) {
          for (const pat of lowMatch.forbidAddedLinePatterns) {
            const rx = new RegExp(pat, "i");
            if (file.addedLines.some((line) => rx.test(line))) {
              fileTier = maxTier(fileTier, "medium");
              matchedRuleIds.add(`${lowMatch.id}_FORBIDDEN_CONTENT`);
            }
          }
        }
      }
    }
  }

  // 3. Diff-line triggers apply regardless of path.
  for (const trigger of policy.highLineTriggers) {
    const rx = new RegExp(trigger.pattern, "i");
    const checkAdded = trigger.target === "added" || trigger.target === "both";
    const checkRemoved = trigger.target === "removed" || trigger.target === "both";
    if (
      (checkAdded && file.addedLines.some((l) => rx.test(l))) ||
      (checkRemoved && file.removedLines.some((l) => rx.test(l)))
    ) {
      fileTier = maxTier(fileTier, "high");
      matchedRuleIds.add(trigger.id);
    }
  }

  return fileTier;
}

/**
 * Deterministic risk floor: closed Low allowlist, all-match max precedence, diff triggers, and LOC thresholds.
 * Monotone under file/line additions and invariant under file and policy-rule reordering.
 */
export function evaluateFloor(
  manifest: DiffManifest,
  guard: GuardVerdict,
  policy: PolicySet
): FloorVerdict {
  let floorTier: Tier = "low";
  const matchedRuleIds = new Set<string>();
  const reasons = new Set<string>();
  let changedLines = 0;

  for (const file of manifest.files) {
    const added = Math.max(0, file.addedCount, file.addedLines.length);
    const removed = Math.max(0, file.removedCount, file.removedLines.length);
    changedLines += added + removed;

    const fileTier = evaluateSingleFileFloor(file, policy, matchedRuleIds, reasons);
    floorTier = maxTier(floorTier, fileTier);
  }

  if (changedLines > policy.sizeThresholds.mediumMaxLines) {
    floorTier = maxTier(floorTier, "high");
    matchedRuleIds.add("SIZE_GE_HIGH_THRESHOLD");
  } else if (changedLines > policy.sizeThresholds.lowMaxLines) {
    floorTier = maxTier(floorTier, "medium");
    matchedRuleIds.add("SIZE_GE_MEDIUM_THRESHOLD");
  }

  const authorFloor: Tier = manifest.authorTier ?? "low";
  if (manifest.authorTier) {
    matchedRuleIds.add(`AUTHOR_FLOOR_${manifest.authorTier.toUpperCase()}`);
  }

  const baseTier = maxTier(authorFloor, guard.guardTier, floorTier);

  return {
    floorTier,
    baseTier,
    changedLines,
    matchedRuleIds: Array.from(matchedRuleIds).sort(),
    reasons: Array.from(reasons).sort(),
  };
}
