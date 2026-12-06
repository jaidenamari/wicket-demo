import { execFileSync, spawnSync } from "node:child_process";
import type { DiffFile, DiffHunk, DiffManifest, Tier } from "./types.ts";

function unquoteGitPath(raw: string): string {
  const s = raw.trim();
  if (s === "/dev/null") return "";
  if (s.startsWith('"') && s.endsWith('"')) {
    return s
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\")
      .replace(/\\t/g, "\t")
      .replace(/\\n/g, "\n");
  }
  return s;
}

/**
 * Parse a standard unified git diff (`git diff -M` / `.patch` text) into a DiffFile array,
 * preserving ordered hunks, hunk headers, and unchanged surrounding context lines alongside
 * extracted added/removed line arrays.
 */
export function parseUnifiedDiff(patchText: string): DiffFile[] {
  const files: DiffFile[] = [];
  const lines = patchText.split(/\r?\n/);

  let current: DiffFile | null = null;
  let currentHunk: DiffHunk | null = null;
  let inHunk = false;

  const pushCurrent = () => {
    if (current) {
      current.addedCount = current.addedLines.length;
      current.removedCount = current.removedLines.length;
      files.push(current);
      current = null;
      currentHunk = null;
      inHunk = false;
    }
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      pushCurrent();
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      const oldGuess = m?.[1] ? unquoteGitPath(m[1]) : null;
      const newGuess = m?.[2] ? unquoteGitPath(m[2]) : null;
      current = {
        oldPath: oldGuess,
        newPath: newGuess,
        status: "modified",
        addedLines: [],
        removedLines: [],
        addedCount: 0,
        removedCount: 0,
        hunks: [],
      };
      continue;
    }

    if (!current) continue;

    if (!inHunk) {
      if (line.startsWith("new file mode ")) {
        current.status = "added";
        current.oldPath = null;
        current.newMode = line.slice("new file mode ".length).trim();
      } else if (line.startsWith("deleted file mode ")) {
        current.status = "deleted";
        current.newPath = null;
        current.oldMode = line.slice("deleted file mode ".length).trim();
      } else if (line.startsWith("old mode ")) {
        current.oldMode = line.slice("old mode ".length).trim();
      } else if (line.startsWith("new mode ")) {
        current.newMode = line.slice("new mode ".length).trim();
      } else if (line.startsWith("rename from ")) {
        current.status = "renamed";
        current.oldPath = unquoteGitPath(line.slice("rename from ".length));
      } else if (line.startsWith("rename to ")) {
        current.status = "renamed";
        current.newPath = unquoteGitPath(line.slice("rename to ".length));
      } else if (line.startsWith("copy from ")) {
        current.status = "copied";
        current.oldPath = unquoteGitPath(line.slice("copy from ".length));
      } else if (line.startsWith("copy to ")) {
        current.status = "copied";
        current.newPath = unquoteGitPath(line.slice("copy to ".length));
      } else if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
        current.isBinary = true;
      } else if (line.startsWith("--- ")) {
        const p = line.slice(4).trim();
        if (p === "/dev/null") {
          current.oldPath = null;
          if (current.status === "modified") current.status = "added";
        } else if (p.startsWith("a/")) {
          current.oldPath = unquoteGitPath(p.slice(2));
        }
      } else if (line.startsWith("+++ ")) {
        const p = line.slice(4).trim();
        if (p === "/dev/null") {
          current.newPath = null;
          if (current.status === "modified") current.status = "deleted";
        } else if (p.startsWith("b/")) {
          current.newPath = unquoteGitPath(p.slice(2));
        }
      } else if (line.startsWith("@@ ")) {
        inHunk = true;
        currentHunk = { header: line, lines: [] };
        current.hunks?.push(currentHunk);
      }
      continue;
    }

    if (line.startsWith("@@ ")) {
      inHunk = true;
      currentHunk = { header: line, lines: [] };
      current.hunks?.push(currentHunk);
      continue;
    }
    if (line.startsWith("+")) {
      current.addedLines.push(line.slice(1));
      currentHunk?.lines.push(line);
    } else if (line.startsWith("-")) {
      current.removedLines.push(line.slice(1));
      currentHunk?.lines.push(line);
    } else if (line.startsWith(" ") || line.startsWith("\\")) {
      currentHunk?.lines.push(line);
    }
  }

  pushCurrent();
  return files;
}

export function extractDeclaredRiskTier(prBody?: string): Tier | undefined {
  if (!prBody) return undefined;
  const m = /\*\*Risk level:\s*(Low|Medium|High)\*\*/i.exec(prBody);
  if (!m?.[1]) return undefined;
  return m[1].toLowerCase() as Tier;
}

function isGitAncestor(repoDir: string, ancestorSha: string, descendantSha: string): boolean {
  const res = spawnSync("git", ["merge-base", "--is-ancestor", ancestorSha, descendantSha], {
    cwd: repoDir,
    stdio: "ignore",
  });
  return res.status === 0;
}

/**
 * Resolve and cryptographically verify that `mergeCommitSha` is the genuine merge candidate of
 * `(baseSha, headSha)`. When `--merge` is omitted on diverged branches, materializes a deterministic,
 * timestamp-invariant 2-parent merge commit (`GIT_AUTHOR_DATE = GIT_COMMITTER_DATE = "0 +0000"`) so
 * separate stages (`policy` -> `judge` -> `publish`) always derive the exact same `mergeCommitSha`.
 */
export function resolveVerifiedMergeCandidate(options: {
  repoDir: string;
  baseSha: string;
  headSha: string;
  mergeCommitSha?: string;
}): { baseSha: string; headSha: string; mergeCommitSha: string; diffTreeSha: string } {
  const { repoDir } = options;
  const baseSha = execFileSync("git", ["rev-parse", "--verify", `${options.baseSha}^{commit}`], {
    cwd: repoDir,
    encoding: "utf8",
  }).trim();
  const headSha = execFileSync("git", ["rev-parse", "--verify", `${options.headSha}^{commit}`], {
    cwd: repoDir,
    encoding: "utf8",
  }).trim();

  if (options.mergeCommitSha !== undefined) {
    const mergeSha = execFileSync(
      "git",
      ["rev-parse", "--verify", `${options.mergeCommitSha}^{commit}`],
      { cwd: repoDir, encoding: "utf8" }
    ).trim();

    if (mergeSha === headSha) {
      if (headSha !== baseSha && !isGitAncestor(repoDir, baseSha, headSha)) {
        throw new Error(
          `Invalid --merge commit ${mergeSha}: head ${headSha} is not a fast-forward descendant of base ${baseSha}`
        );
      }
      return { baseSha, headSha, mergeCommitSha: mergeSha, diffTreeSha: mergeSha };
    }

    const parentLine = execFileSync("git", ["rev-list", "--parents", "-n", "1", mergeSha], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    const parts = parentLine.split(/\s+/);
    if (parts.length !== 3 || parts[1] !== baseSha || parts[2] !== headSha) {
      throw new Error(
        `Invalid --merge commit ${mergeSha}: expected merge parents (${baseSha}, ${headSha}), got (${parts.slice(1).join(", ")})`
      );
    }
    return { baseSha, headSha, mergeCommitSha: mergeSha, diffTreeSha: mergeSha };
  }

  if (headSha === baseSha || isGitAncestor(repoDir, baseSha, headSha)) {
    return { baseSha, headSha, mergeCommitSha: headSha, diffTreeSha: headSha };
  }

  const treeSha = execFileSync("git", ["merge-tree", "--write-tree", baseSha, headSha], {
    cwd: repoDir,
    encoding: "utf8",
  }).trim();
  const materializedMergeSha = execFileSync(
    "git",
    ["commit-tree", treeSha, "-p", baseSha, "-p", headSha, "-m", "Wicket merge candidate"],
    {
      cwd: repoDir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Wicket Gate",
        GIT_AUTHOR_EMAIL: "wicket@localhost",
        GIT_AUTHOR_DATE: "1970-01-01T00:00:00Z",
        GIT_COMMITTER_NAME: "Wicket Gate",
        GIT_COMMITTER_EMAIL: "wicket@localhost",
        GIT_COMMITTER_DATE: "1970-01-01T00:00:00Z",
      },
    }
  ).trim();
  return {
    baseSha,
    headSha,
    mergeCommitSha: materializedMergeSha,
    diffTreeSha: materializedMergeSha,
  };
}

export function readGitDiffManifest(options: {
  repoDir: string;
  baseSha: string;
  headSha: string;
  mergeCommitSha?: string;
  prTitle?: string;
  prBody?: string;
  authorTier?: Tier;
}): DiffManifest {
  const verified = resolveVerifiedMergeCandidate({
    repoDir: options.repoDir,
    baseSha: options.baseSha,
    headSha: options.headSha,
    mergeCommitSha: options.mergeCommitSha,
  });

  const patch = execFileSync(
    "git",
    [
      "diff",
      "--find-renames=50%",
      "--no-ext-diff",
      "--unified=5",
      verified.baseSha,
      verified.diffTreeSha,
    ],
    { cwd: options.repoDir, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }
  );
  const files = parseUnifiedDiff(patch);
  const declared = options.authorTier ?? extractDeclaredRiskTier(options.prBody);
  return {
    baseSha: verified.baseSha,
    headSha: verified.headSha,
    mergeCommitSha: verified.mergeCommitSha,
    files,
    authorTier: declared,
    prTitle: options.prTitle,
    prBody: options.prBody,
  };
}
