import { createHash } from "node:crypto";
import { matchGlob, normalizeRepoPath } from "./glob.ts";
import { parseRatchetVerdict, readBoundedResponseText } from "./ratchet.ts";
import { formatCheckRunTitle, formatMarkdownReceipt } from "./receipt.ts";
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
const PR_SUMMARY_COMMENT_MARKER = "<!-- wicket-pr-summary -->";
const CHECKS_JOB_ATTESTATION_RX = /^wicket-checks \(([0-9a-f]{40}):([0-9a-f]{40}):([0-9a-f]{40})\)$/;
const GATE_ATTEST_JOB_RX = /^wicket-(?:publish|attest) \(([0-9a-f]{32,64})\)$/;
const GATE_EXTERNAL_ID_RX = /^wicket-gate:(\d+)$/;
const MAX_PAGINATION_PAGES = 20;

export function computeMarkerDigest(rawRecordJson: string): string {
  return createHash("sha256").update(rawRecordJson, "utf8").digest("hex");
}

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
  mergeCommitSha?: string;
  ratchetVerdict?: RatchetVerdict;
}

export function serializePriorAttemptRecord(
  receipt: ClearanceReceipt,
  evaluatedRatchet?: RatchetVerdict
): { rawJson: string; markerDigest: string } {
  const record: StoredAttemptRecord = {
    baseSha: receipt.baseSha,
    headSha: receipt.headSha,
    mergeCommitSha: receipt.mergeCommitSha,
    policyDigest: receipt.policyDigest,
    llmTier: receipt.effectiveLlmTier,
    ...(evaluatedRatchet && evaluatedRatchet.status === "evaluated"
      ? { ratchetVerdict: evaluatedRatchet }
      : {}),
  };
  const rawJson = JSON.stringify(record);
  return { rawJson, markerDigest: computeMarkerDigest(rawJson) };
}

export function embedPriorAttemptMarker(
  markdown: string,
  receipt: ClearanceReceipt,
  evaluatedRatchet?: RatchetVerdict
): string {
  const { rawJson } = serializePriorAttemptRecord(receipt, evaluatedRatchet);
  return `${markdown}\n\n${RECEIPT_MARKER_PREFIX}${rawJson}${RECEIPT_MARKER_SUFFIX}`;
}

export function extractRawMarkerPayload(summary: string): string | null {
  const start = summary.indexOf(RECEIPT_MARKER_PREFIX);
  if (start === -1) return null;
  const end = summary.indexOf(RECEIPT_MARKER_SUFFIX, start + RECEIPT_MARKER_PREFIX.length);
  if (end === -1) return null;
  return summary.slice(start + RECEIPT_MARKER_PREFIX.length, end).trim();
}

export function extractPriorAttemptsFromSummaries(
  summaries: readonly string[]
): StoredAttemptRecord[] {
  const out: StoredAttemptRecord[] = [];
  for (const summary of summaries) {
    const raw = extractRawMarkerPayload(summary);
    if (!raw) continue;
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
            const candidateVerdict = parseRatchetVerdict(JSON.stringify(parsed.ratchetVerdict));
            if (
              candidateVerdict.baseSha === parsed.baseSha &&
              candidateVerdict.headSha === parsed.headSha &&
              candidateVerdict.policyDigest === parsed.policyDigest &&
              (typeof parsed.mergeCommitSha !== "string" ||
                candidateVerdict.mergeCommitSha === parsed.mergeCommitSha)
            ) {
              ratchetVerdict = candidateVerdict;
            }
          } catch {
            ratchetVerdict = undefined;
          }
        }
        out.push({
          baseSha: parsed.baseSha,
          headSha: parsed.headSha,
          ...(typeof parsed.mergeCommitSha === "string"
            ? { mergeCommitSha: parsed.mergeCommitSha }
            : {}),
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

function parseNextLinkHeader(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const m = /<([^>]+)>\s*;\s*rel="next"/i.exec(part);
    if (m?.[1]) return m[1];
  }
  return null;
}

async function githubRequestWithHeaders<T>(options: {
  url: string;
  token: string;
  method?: "GET" | "POST" | "PATCH";
  body?: unknown;
}): Promise<{ data: T; link: string | null }> {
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
  const link = res.headers.get("link");
  const text = await readBoundedResponseText(res, 512_000);
  return { data: JSON.parse(text) as T, link };
}

async function githubFetchPaginatedItems<T>(options: {
  initialUrl: string;
  token: string;
  extract: (pageData: unknown) => readonly T[];
  maxPages?: number;
}): Promise<T[]> {
  const maxPages = options.maxPages ?? MAX_PAGINATION_PAGES;
  const collected: T[] = [];
  let nextUrl: string | null = options.initialUrl;
  let pagesRead = 0;

  while (nextUrl !== null) {
    if (pagesRead >= maxPages) {
      throw new Error(
        `GitHub API pagination exceeded ${maxPages} pages on ${options.initialUrl}; refusing incomplete security history`
      );
    }
    const { data, link } = await githubRequestWithHeaders<unknown>({
      url: nextUrl,
      token: options.token,
    });
    pagesRead += 1;
    for (const item of options.extract(data)) {
      collected.push(item);
    }
    nextUrl = parseNextLinkHeader(link);
  }

  return collected;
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
  const { data } = await githubRequestWithHeaders<{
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

/**
 * Establish actual tested merge/base/head evidence from the `wicket-checks.yml` workflow run's
 * attested job (`wicket-checks (<mergeSha>:<baseSha>:<headSha>)`). Never substitutes `expectedMergeSha`!
 */
export async function fetchGitHubChecksEvidence(options: {
  apiBase?: string;
  repo: string;
  baseSha?: string;
  headSha: string;
  expectedMergeSha?: string;
  workflowUntouched: boolean;
  token: string;
}): Promise<ChecksEvidence> {
  const apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
  const runs = await githubFetchPaginatedItems<{
    id?: number;
    path?: string;
    event?: string;
    head_sha?: string;
    status?: string;
    conclusion?: string | null;
  }>({
    initialUrl: `${apiBase}/repos/${options.repo}/actions/runs?head_sha=${encodeURIComponent(options.headSha)}&per_page=50`,
    token: options.token,
    extract: (d) =>
      ((d as { workflow_runs?: unknown[] }).workflow_runs ?? []) as Array<{
        id?: number;
        path?: string;
        event?: string;
        head_sha?: string;
        status?: string;
        conclusion?: string | null;
      }>,
  });

  const matching = runs.find(
    (r) =>
      r.path === ".github/workflows/wicket-checks.yml" &&
      r.head_sha === options.headSha &&
      (r.event === undefined || r.event === "pull_request")
  );

  if (!matching || matching.status !== "completed" || typeof matching.id !== "number") {
    return {
      workflowShaTrusted: false,
      conclusion: "missing",
      testedSha: "",
    };
  }

  const jobs = await githubFetchPaginatedItems<{
    name?: string;
    status?: string;
    conclusion?: string | null;
  }>({
    initialUrl: `${apiBase}/repos/${options.repo}/actions/runs/${matching.id}/jobs?per_page=100`,
    token: options.token,
    extract: (d) =>
      ((d as { jobs?: unknown[] }).jobs ?? []) as Array<{
        name?: string;
        status?: string;
        conclusion?: string | null;
      }>,
  });

  let attestedJob:
    | {
        conclusion: string | null | undefined;
        testedMergeSha: string;
        testedBaseSha: string;
        testedHeadSha: string;
      }
    | undefined;

  for (const j of jobs) {
    if (j.status !== "completed" || typeof j.name !== "string") continue;
    const m = CHECKS_JOB_ATTESTATION_RX.exec(j.name);
    if (m?.[1] && m[2] && m[3]) {
      attestedJob = {
        conclusion: j.conclusion,
        testedMergeSha: m[1],
        testedBaseSha: m[2],
        testedHeadSha: m[3],
      };
      break;
    }
  }

  if (!attestedJob) {
    return {
      workflowShaTrusted: false,
      conclusion: "missing",
      testedSha: "",
    };
  }

  const runSucceeded =
    matching.conclusion === "success" && attestedJob.conclusion === "success";
  const conclusion: ChecksEvidence["conclusion"] = runSucceeded
    ? "success"
    : matching.conclusion === "cancelled" || attestedJob.conclusion === "cancelled"
      ? "cancelled"
      : matching.conclusion === "skipped" || attestedJob.conclusion === "skipped"
        ? "skipped"
        : "failure";

  return {
    workflowShaTrusted: options.workflowUntouched,
    conclusion,
    testedSha: attestedJob.testedMergeSha,
    testedBaseSha: attestedJob.testedBaseSha,
    testedHeadSha: attestedJob.testedHeadSha,
  };
}

interface GateRunAttestationInfo {
  isTrustedGateWorkflow: boolean;
  runCompleted: boolean;
  runCancelled: boolean;
  completedDigests: ReadonlySet<string>;
  scheduledDigests: ReadonlySet<string>;
}

/**
 * Retrieve complete chronological PR reviews and verified prior `wicket/clearance` records (`filter=all`).
 * - Any HTTP/network outage during provenance lookup (`503`, `500`, etc.) throws rather than silently dropping
 *   prior High history!
 * - Completed `wicket-attest`/`wicket-publish` digests admit full cached records.
 * - Queued or cancelled run-owned attestations NEVER waive a check (`ratchetVerdict` omitted), while preserving
 *   any recorded escalation (`llmTier` / indeterminate High hold) so cancelling between publication and attestation
 *   cannot erase a real High!
 * - Unattested digests from another workflow borrowing `external_id: wicket-gate:<runId>` are rejected.
 */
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
  const peersSet = new Set<string>(codeownersSet);
  for (const dom of Object.values(options.policy.domains)) {
    for (const p of dom.peers) peersSet.add(p);
    for (const fb of dom.fallback) peersSet.add(fb);
  }

  const rawReviews = await githubFetchPaginatedItems<{
    user?: { login?: string; type?: string };
    commit_id?: string;
    state?: string;
  }>({
    initialUrl: `${apiBase}/repos/${options.repo}/pulls/${options.prNumber}/reviews?per_page=100`,
    token: options.token,
    extract: (d) =>
      Array.isArray(d)
        ? (d as Array<{ user?: { login?: string; type?: string }; commit_id?: string; state?: string }>)
        : [],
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
    const isCodeowner = codeownersSet.has(login);
    const isPeer = peersSet.has(login);
    reviews.push({
      reviewer: login,
      headSha: r.commit_id,
      state,
      isBot: r.user?.type !== "User",
      isAuthor: login === options.authorLogin,
      isPeer,
      isCodeowner,
    });
  }

  const checkRuns = await githubFetchPaginatedItems<{
    name?: string;
    external_id?: string | null;
    app?: { slug?: string; id?: number };
    output?: { summary?: string | null };
  }>({
    initialUrl: `${apiBase}/repos/${options.repo}/commits/${encodeURIComponent(options.headSha)}/check-runs?check_name=wicket%2Fclearance&filter=all&per_page=100`,
    token: options.token,
    extract: (d) =>
      ((d as { check_runs?: unknown[] }).check_runs ?? []) as Array<{
        name?: string;
        external_id?: string | null;
        app?: { slug?: string; id?: number };
        output?: { summary?: string | null };
      }>,
  });

  const runCache = new Map<string, GateRunAttestationInfo>();
  const verifiedSummaries: string[] = [];
  const escalationOnlySummaries: string[] = [];

  for (const cr of checkRuns) {
    if (cr.name !== "wicket/clearance" && cr.name !== undefined) continue;
    if (cr.app?.slug !== "github-actions") continue;
    const extMatch = GATE_EXTERNAL_ID_RX.exec(cr.external_id ?? "");
    if (!extMatch?.[1]) continue;
    const summary = cr.output?.summary ?? "";
    const rawMarker = extractRawMarkerPayload(summary);
    if (!rawMarker) continue;

    const runId = extMatch[1];
    let info = runCache.get(runId);
    if (info === undefined) {
      const { data: runInfo } = await githubRequestWithHeaders<{
        path?: string;
        head_branch?: string;
        status?: string;
        conclusion?: string | null;
      }>({
        url: `${apiBase}/repos/${options.repo}/actions/runs/${runId}`,
        token: options.token,
      });

      if (
        runInfo.path !== ".github/workflows/wicket-gate.yml" ||
        runInfo.head_branch !== "main"
      ) {
        info = {
          isTrustedGateWorkflow: false,
          runCompleted: true,
          runCancelled: false,
          completedDigests: new Set(),
          scheduledDigests: new Set(),
        };
      } else {
        const jobs = await githubFetchPaginatedItems<{
          name?: string;
          status?: string;
          conclusion?: string | null;
        }>({
          initialUrl: `${apiBase}/repos/${options.repo}/actions/runs/${runId}/jobs?per_page=100`,
          token: options.token,
          extract: (d) =>
            ((d as { jobs?: unknown[] }).jobs ?? []) as Array<{
              name?: string;
              status?: string;
              conclusion?: string | null;
            }>,
        });
        const completedDigests = new Set<string>();
        const scheduledDigests = new Set<string>();
        for (const j of jobs) {
          if (typeof j.name !== "string") continue;
          const m = GATE_ATTEST_JOB_RX.exec(j.name);
          if (!m?.[1]) continue;
          scheduledDigests.add(m[1]);
          if (j.status === "completed" && j.conclusion === "success") {
            completedDigests.add(m[1]);
          }
        }
        info = {
          isTrustedGateWorkflow: true,
          runCompleted: runInfo.status === undefined || runInfo.status === "completed",
          runCancelled: runInfo.conclusion === "cancelled",
          completedDigests,
          scheduledDigests,
        };
      }
      runCache.set(runId, info);
    }

    if (!info.isTrustedGateWorkflow) continue;

    const fullDigest = computeMarkerDigest(rawMarker);
    const shortDigest = fullDigest.slice(0, 32);

    if (info.completedDigests.has(fullDigest) || info.completedDigests.has(shortDigest)) {
      verifiedSummaries.push(summary);
    } else if (
      info.scheduledDigests.has(fullDigest) ||
      info.scheduledDigests.has(shortDigest) ||
      ((!info.runCompleted || info.runCancelled) &&
        info.scheduledDigests.size === 0 &&
        info.completedDigests.size === 0)
    ) {
      // Attestation job was scheduled (or gate run was cancelled mid-publish before job scheduling):
      // preserve upward risk escalation (`llmTier`), never grant cached Low `ratchetVerdict` reuse!
      escalationOnlySummaries.push(summary);
    }
  }

  const priorAttempts = extractPriorAttemptsFromSummaries(verifiedSummaries);
  for (const esc of extractPriorAttemptsFromSummaries(escalationOnlySummaries)) {
    priorAttempts.push({
      baseSha: esc.baseSha,
      headSha: esc.headSha,
      ...(esc.mergeCommitSha ? { mergeCommitSha: esc.mergeCommitSha } : {}),
      policyDigest: esc.policyDigest,
      llmTier: esc.llmTier,
    });
  }

  return {
    reviews,
    priorAttempts,
  };
}

export async function publishGitHubClearanceCheck(options: {
  apiBase?: string;
  repo: string;
  headSha: string;
  runId?: string;
  receipt: ClearanceReceipt;
  evaluatedRatchet?: RatchetVerdict;
  token: string;
}): Promise<{ markerDigest: string }> {
  const apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
  const md = formatMarkdownReceipt(options.receipt);
  const { rawJson, markerDigest } = serializePriorAttemptRecord(
    options.receipt,
    options.evaluatedRatchet
  );
  const summaryWithMarker = `${md}\n\n${RECEIPT_MARKER_PREFIX}${rawJson}${RECEIPT_MARKER_SUFFIX}`;
  const runId = options.runId ?? process.env.GITHUB_RUN_ID ?? "";

  const ghConclusion =
    options.receipt.clearanceConclusion === "success"
      ? "success"
      : options.receipt.checksAccepted
        ? "action_required"
        : "failure";

  await githubRequestWithHeaders({
    url: `${apiBase}/repos/${options.repo}/check-runs`,
    method: "POST",
    token: options.token,
    body: {
      name: "wicket/clearance",
      head_sha: options.headSha,
      ...(runId ? { external_id: `wicket-gate:${runId}` } : {}),
      status: "completed",
      conclusion: ghConclusion,
      output: {
        title: formatCheckRunTitle(options.receipt),
        summary: summaryWithMarker,
      },
    },
  });

  return { markerDigest };
}

/**
 * Upsert a single formatted sticky Wicket summary comment on the PR conversation timeline
 * (`<!-- wicket-pr-summary -->`) so reviewers and presenters see the structured verdict without
 * clicking into nested Actions logs, and reruns update in place rather than spamming comments.
 */
export async function upsertGitHubPrComment(options: {
  apiBase?: string;
  repo: string;
  prNumber: number;
  receipt: ClearanceReceipt;
  token: string;
}): Promise<void> {
  const apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
  const body = `${PR_SUMMARY_COMMENT_MARKER}\n${formatMarkdownReceipt(options.receipt)}`;

  const comments = await githubFetchPaginatedItems<{
    id?: number;
    body?: string | null;
    user?: { login?: string; type?: string };
  }>({
    initialUrl: `${apiBase}/repos/${options.repo}/issues/${options.prNumber}/comments?per_page=100`,
    token: options.token,
    extract: (d) =>
      Array.isArray(d)
        ? (d as Array<{ id?: number; body?: string | null; user?: { login?: string; type?: string } }>)
        : [],
  });

  const existing = comments.find(
    (c) =>
      typeof c.id === "number" &&
      c.user?.type === "Bot" &&
      typeof c.body === "string" &&
      c.body.includes(PR_SUMMARY_COMMENT_MARKER)
  );

  if (existing && typeof existing.id === "number") {
    await githubRequestWithHeaders({
      url: `${apiBase}/repos/${options.repo}/issues/comments/${existing.id}`,
      method: "PATCH",
      token: options.token,
      body: { body },
    });
  } else {
    await githubRequestWithHeaders({
      url: `${apiBase}/repos/${options.repo}/issues/${options.prNumber}/comments`,
      method: "POST",
      token: options.token,
      body: { body },
    });
  }
}
