import { matchGlob, normalizeRepoPath } from "./glob.ts";
import { parseRatchetVerdict, readBoundedResponseText } from "./ratchet.ts";
import { formatMarkdownReceipt } from "./receipt.ts";
import {
  isTier,
  type ChecksEvidence,
  type ClearanceReceipt,
  type DiffManifest,
  type HumanApproval,
  type PolicySet,
  type PriorAttempt,
  type RatchetVerdict,
} from "./types.ts";

const RECEIPT_MARKER_PREFIX = "<!-- wicket-prior-attempt:";
const RECEIPT_MARKER_SUFFIX = "-->";

/**
 * Returns `true` iff the candidate diff did NOT touch `.github/workflows/**`.
 * Because `wicket-checks.yml` runs on `pull_request`, its execution evidence is trusted
 * iff `.github/workflows/**` in the candidate is identical to trusted `baseSha`.
 */
export function isChecksWorkflowUntouched(manifest: DiffManifest): boolean {
  for (const f of manifest.files) {
    for (const raw of [f.oldPath, f.newPath]) {
      if (raw === null) continue;
      const norm = normalizeRepoPath(raw);
      if (norm === null) return false;
      if (matchGlob(norm, ".github/workflows/**")) {
        return false;
      }
    }
  }
  return true;
}

export interface StoredAttemptRecord extends PriorAttempt {
  ratchetVerdict?: RatchetVerdict;
}

export function embedPriorAttemptMarker(
  markdown: string,
  receipt: ClearanceReceipt,
  evaluatedRatchet?: RatchetVerdict
): string {
  const record: StoredAttemptRecord = {
    baseSha: receipt.baseSha,
    headSha: receipt.headSha,
    policyDigest: receipt.policyDigest,
    llmTier: receipt.effectiveLlmTier,
    ...(evaluatedRatchet && evaluatedRatchet.status === "evaluated"
      ? { ratchetVerdict: evaluatedRatchet }
      : {}),
  };
  return `${markdown}\n\n${RECEIPT_MARKER_PREFIX}${JSON.stringify(record)}${RECEIPT_MARKER_SUFFIX}`;
}

export function extractPriorAttemptsFromSummaries(
  summaries: readonly string[]
): StoredAttemptRecord[] {
  const out: StoredAttemptRecord[] = [];
  for (const summary of summaries) {
    const start = summary.indexOf(RECEIPT_MARKER_PREFIX);
    if (start === -1) continue;
    const end = summary.indexOf(RECEIPT_MARKER_SUFFIX, start + RECEIPT_MARKER_PREFIX.length);
    if (end === -1) continue;
    const raw = summary.slice(start + RECEIPT_MARKER_PREFIX.length, end).trim();
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (
        typeof parsed.baseSha === "string" &&
        typeof parsed.headSha === "string" &&
        typeof parsed.policyDigest === "string" &&
        (parsed.llmTier === null || isTier(parsed.llmTier))
      ) {
        let ratchetVerdict: RatchetVerdict | undefined;
        if (parsed.ratchetVerdict && typeof parsed.ratchetVerdict === "object") {
          try {
            ratchetVerdict = parseRatchetVerdict(JSON.stringify(parsed.ratchetVerdict));
          } catch {
            ratchetVerdict = undefined;
          }
        }
        out.push({
          baseSha: parsed.baseSha,
          headSha: parsed.headSha,
          policyDigest: parsed.policyDigest,
          llmTier: parsed.llmTier,
          ...(ratchetVerdict ? { ratchetVerdict } : {}),
        });
      }
    } catch {
      // Ignore malformed marker
    }
  }
  return out;
}

async function githubRequestJson<T>(options: {
  url: string;
  token: string;
  method?: "GET" | "POST";
  body?: unknown;
}): Promise<T> {
  const res = await fetch(options.url, {
    method: options.method ?? "GET",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${options.token}`,
      "x-github-api-version": "2022-11-28",
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`GitHub API ${options.method ?? "GET"} ${options.url} failed: HTTP ${res.status}`);
  }
  const text = await readBoundedResponseText(res, 512_000);
  return JSON.parse(text) as T;
}

export interface GitHubPullRequestMetadata {
  number: number;
  baseSha: string;
  headSha: string;
  mergeCommitSha: string | null;
  authorLogin: string;
  isSameRepo: boolean;
  title: string;
  body: string;
}

export async function fetchGitHubPullRequest(options: {
  apiBase?: string;
  repo: string;
  prNumber: number;
  token: string;
}): Promise<GitHubPullRequestMetadata> {
  const apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
  const data = await githubRequestJson<{
    number: number;
    title?: string;
    body?: string | null;
    merge_commit_sha?: string | null;
    user?: { login?: string };
    base?: { sha?: string; repo?: { full_name?: string } };
    head?: { sha?: string; repo?: { full_name?: string } };
  }>({
    url: `${apiBase}/repos/${options.repo}/pulls/${options.prNumber}`,
    token: options.token,
  });

  if (!data.base?.sha || !data.head?.sha || !data.user?.login) {
    throw new Error("Incomplete pull request payload from GitHub API");
  }

  return {
    number: data.number,
    baseSha: data.base.sha,
    headSha: data.head.sha,
    mergeCommitSha: data.merge_commit_sha ?? null,
    authorLogin: data.user.login,
    isSameRepo: Boolean(
      data.head.repo?.full_name &&
        data.base.repo?.full_name &&
        data.head.repo.full_name === data.base.repo.full_name
    ),
    title: data.title ?? "",
    body: data.body ?? "",
  };
}

export async function fetchGitHubChecksEvidence(options: {
  apiBase?: string;
  repo: string;
  headSha: string;
  expectedMergeSha: string;
  workflowUntouched: boolean;
  token: string;
}): Promise<ChecksEvidence> {
  const apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
  const runs = await githubRequestJson<{
    workflow_runs?: Array<{
      path?: string;
      head_sha?: string;
      status?: string;
      conclusion?: string | null;
    }>;
  }>({
    url: `${apiBase}/repos/${options.repo}/actions/runs?head_sha=${encodeURIComponent(options.headSha)}&per_page=50`,
    token: options.token,
  });

  // Inspect the newest run for wicket-checks.yml on headSha; if still queued/in_progress, treat as missing
  // rather than falling back to an older completed attempt!
  const matching = (runs.workflow_runs ?? []).find(
    (r) =>
      r.path === ".github/workflows/wicket-checks.yml" &&
      r.head_sha === options.headSha
  );

  if (!matching || matching.status !== "completed") {
    return {
      workflowShaTrusted: options.workflowUntouched,
      conclusion: "missing",
      testedSha: options.expectedMergeSha,
    };
  }

  const conclusion: ChecksEvidence["conclusion"] =
    matching.conclusion === "success"
      ? "success"
      : matching.conclusion === "cancelled"
        ? "cancelled"
        : matching.conclusion === "skipped"
          ? "skipped"
          : "failure";

  return {
    workflowShaTrusted: options.workflowUntouched,
    conclusion,
    testedSha: options.expectedMergeSha,
  };
}

export async function fetchGitHubReviewsAndPriors(options: {
  apiBase?: string;
  repo: string;
  prNumber: number;
  headSha: string;
  authorLogin: string;
  policy: PolicySet;
  token: string;
}): Promise<{ reviews: HumanApproval[]; priorAttempts: StoredAttemptRecord[] }> {
  const apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
  const codeownersSet = new Set(Object.values(options.policy.codeownersPools).flat());

  const rawReviews = await githubRequestJson<
    Array<{
      user?: { login?: string; type?: string };
      commit_id?: string;
      state?: string;
    }>
  >({
    url: `${apiBase}/repos/${options.repo}/pulls/${options.prNumber}/reviews?per_page=100`,
    token: options.token,
  });

  const reviews: HumanApproval[] = [];
  for (const r of rawReviews) {
    const login = r.user?.login;
    const state = r.state;
    if (!login || !r.commit_id) continue;
    if (
      state !== "APPROVED" &&
      state !== "CHANGES_REQUESTED" &&
      state !== "DISMISSED" &&
      state !== "COMMENTED"
    ) {
      continue;
    }
    reviews.push({
      reviewer: login,
      headSha: r.commit_id,
      state,
      isBot: r.user?.type !== "User",
      isAuthor: login === options.authorLogin,
      isCodeowner: codeownersSet.has(login),
    });
  }

  const checkRuns = await githubRequestJson<{
    check_runs?: Array<{ name?: string; output?: { summary?: string | null } }>;
  }>({
    url: `${apiBase}/repos/${options.repo}/commits/${encodeURIComponent(options.headSha)}/check-runs?check_name=wicket%2Fclearance&per_page=50`,
    token: options.token,
  });

  const summaries = (checkRuns.check_runs ?? [])
    .filter((cr) => cr.name === "wicket/clearance")
    .map((cr) => cr.output?.summary ?? "")
    .filter(Boolean);

  return {
    reviews,
    priorAttempts: extractPriorAttemptsFromSummaries(summaries),
  };
}

export async function publishGitHubClearanceCheck(options: {
  apiBase?: string;
  repo: string;
  headSha: string;
  receipt: ClearanceReceipt;
  evaluatedRatchet?: RatchetVerdict;
  token: string;
}): Promise<void> {
  const apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
  const md = formatMarkdownReceipt(options.receipt);
  const summaryWithMarker = embedPriorAttemptMarker(md, options.receipt, options.evaluatedRatchet);

  await githubRequestJson({
    url: `${apiBase}/repos/${options.repo}/check-runs`,
    method: "POST",
    token: options.token,
    body: {
      name: "wicket/clearance",
      head_sha: options.headSha,
      status: "completed",
      conclusion: options.receipt.clearanceConclusion,
      output: {
        title: `Wicket: ${options.receipt.lane} (final=${options.receipt.finalTier})`,
        summary: summaryWithMarker,
      },
    },
  });
}
