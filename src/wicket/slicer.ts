import { matchGlob, normalizeRepoPath } from "./glob.ts";
import type { ChangeShape, ContextSlice, DiffManifest, PolicySet } from "./types.ts";

const EXPORT_RX = /\bexport\s+(?:async\s+)?(?:function|const|let|class|interface|type)\s+([A-Za-z0-9_$]+)/;
const MOCK_RX = /\b(?:mock\.fn|vi\.fn|jest\.fn|jest\.spyOn|sinon\.stub|toHaveBeenCalled|toHaveBeenCalledWith)\b/;
const ASSERT_RX = /\b(?:assert\.|expect\s*\(|fc\.assert\s*\()/;

function isTestPath(norm: string): boolean {
  return (
    norm.startsWith("tests/") ||
    norm.endsWith(".test.ts") ||
    norm.endsWith(".spec.ts") ||
    norm.endsWith(".prop.ts")
  );
}

function classifyPathShape(norm: string, policy: PolicySet): ChangeShape {
  if (
    policy.highPathPatterns.some((r) => matchGlob(norm, r.pathPattern)) ||
    matchGlob(norm, "src/app/migrations/**") ||
    matchGlob(norm, "src/app/infra/**") ||
    matchGlob(norm, "src/app/auth/**")
  ) {
    return "D_irreversible";
  }
  if (policy.lowAllowlist.some((r) => matchGlob(norm, r.pathPattern))) {
    return "A_presentation";
  }
  if (
    matchGlob(norm, "src/app/billing/**") ||
    matchGlob(norm, "src/app/lib/**") ||
    norm.endsWith(".prop.ts")
  ) {
    return "B_pure_logic";
  }
  return "C_stateful_workflow";
}

/**
 * Context Slicer: extracts deterministic pre-LLM facts (exports, test:code ratio, mock vs assert density, shapes).
 */
export function buildContextSlice(manifest: DiffManifest, policy: PolicySet): ContextSlice {
  const touchedPaths = new Set<string>();
  const shapes = new Set<ChangeShape>();
  const exportedSymbols = new Set<string>();

  let prodChangedLines = 0;
  let testChangedLines = 0;
  let mockSignalCount = 0;
  let assertionSignalCount = 0;

  for (const file of manifest.files) {
    const added = Math.max(0, file.addedCount, file.addedLines.length);
    const removed = Math.max(0, file.removedCount, file.removedLines.length);
    const delta = added + removed;

    const paths = [file.oldPath, file.newPath]
      .filter((p): p is string => p !== null)
      .map((p) => normalizeRepoPath(p))
      .filter((p): p is string => p !== null);

    const inTest = paths.length > 0 && paths.every(isTestPath);
    if (inTest) {
      testChangedLines += delta;
    } else {
      prodChangedLines += delta;
    }

    for (const p of paths) {
      touchedPaths.add(p);
      if (!isTestPath(p)) {
        shapes.add(classifyPathShape(p, policy));
      }
    }

    for (const line of file.addedLines) {
      const m = EXPORT_RX.exec(line);
      if (m?.[1]) exportedSymbols.add(m[1]);
      if (MOCK_RX.test(line)) mockSignalCount += 1;
      if (ASSERT_RX.test(line)) assertionSignalCount += 1;
    }
  }

  const ratio =
    prodChangedLines === 0
      ? testChangedLines > 0
        ? testChangedLines
        : 0
      : Number((testChangedLines / prodChangedLines).toFixed(2));

  return {
    touchedPaths: Array.from(touchedPaths).sort(),
    shapes: Array.from(shapes).sort(),
    prodChangedLines,
    testChangedLines,
    testToCodeRatio: ratio,
    mockSignalCount,
    assertionSignalCount,
    exportedSymbols: Array.from(exportedSymbols).sort(),
  };
}
