/**
 * Normalize a repository-relative path and reject traversal, null bytes, backslashes, or absolute paths.
 * Returns null when the path is unsafe or invalid so callers fail closed to High.
 */
export function normalizeRepoPath(rawPath: string): string | null {
  if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.length > 4096) {
    return null;
  }
  if (rawPath.includes("\0") || rawPath.includes("\\") || rawPath.startsWith("/")) {
    return null;
  }
  const parts = rawPath.split("/");
  const clean: string[] = [];
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") {
      return null;
    }
    clean.push(part);
  }
  return clean.join("/");
}

const globCache = new Map<string, RegExp>();

/**
 * Match a normalized repository path against a glob pattern (`**`, `*`, `?`).
 */
export function matchGlob(normalizedPath: string, pattern: string): boolean {
  let rx = globCache.get(pattern);
  if (!rx) {
    const cleanPattern = pattern.replace(/^\/+/, "");
    let regexStr = "^";
    let i = 0;
    while (i < cleanPattern.length) {
      const ch = cleanPattern[i]!;
      if (ch === "*" && cleanPattern[i + 1] === "*") {
        if (cleanPattern[i + 2] === "/") {
          regexStr += "(?:.+/)?";
          i += 3;
        } else {
          regexStr += ".*";
          i += 2;
        }
      } else if (ch === "*") {
        regexStr += "[^/]*";
        i += 1;
      } else if (ch === "?") {
        regexStr += "[^/]";
        i += 1;
      } else if ("\\.^$+()[]{}|".includes(ch)) {
        regexStr += "\\" + ch;
        i += 1;
      } else {
        regexStr += ch;
        i += 1;
      }
    }
    regexStr += "$";
    rx = new RegExp(regexStr);
    globCache.set(pattern, rx);
  }
  return rx.test(normalizedPath);
}

export function matchesAnyGlob(normalizedPath: string, patterns: readonly string[]): boolean {
  for (const pattern of patterns) {
    if (matchGlob(normalizedPath, pattern)) {
      return true;
    }
  }
  return false;
}
