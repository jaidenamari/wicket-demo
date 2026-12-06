export type Tier = "low" | "medium" | "high";

const TIER_RANK: Record<Tier, number> = {
  low: 1,
  medium: 2,
  high: 3,
};

export function isTier(value: unknown): value is Tier {
  return value === "low" || value === "medium" || value === "high";
}

export function compareTier(a: Tier, b: Tier): number {
  return TIER_RANK[a] - TIER_RANK[b];
}

export function maxTier(...tiers: Tier[]): Tier {
  let highest: Tier = "low";
  for (const t of tiers) {
    if (TIER_RANK[t] > TIER_RANK[highest]) {
      highest = t;
    }
  }
  return highest;
}

export type FileStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "typechange"
  | "unmerged"
  | "unknown";

export interface DiffHunk {
  header: string;
  lines: string[];
}

export interface DiffFile {
  oldPath: string | null;
  newPath: string | null;
  status: FileStatus;
  oldMode?: string;
  newMode?: string;
  isBinary?: boolean;
  isTruncated?: boolean;
  addedLines: string[];
  removedLines: string[];
  addedCount: number;
  removedCount: number;
  hunks?: DiffHunk[];
}

export interface DiffManifest {
  baseSha: string;
  headSha: string;
  mergeCommitSha: string;
  files: DiffFile[];
  isTruncated?: boolean;
  authorTier?: Tier;
  prTitle?: string;
  prBody?: string;
}

export interface LowAllowRule {
  id: string;
  pathPattern: string;
  forbidAddedLinePatterns?: string[];
  /** Explicit allowlist of CSS property names (plus --* custom properties) on constrained CSS Low surfaces. */
  allowedCssProperties?: string[];
}

export interface HighPathRule {
  id: string;
  pathPattern: string;
}

export interface LineTriggerRule {
  id: string;
  pattern: string;
  target: "added" | "removed" | "both";
}

export interface ConventionRule {
  id: string;
  tier: Tier;
  summary: string;
}

export interface DomainPool {
  paths: string[];
  peers: string[];
  fallback: string[];
}

export type ChangeShape =
  | "A_presentation"
  | "B_pure_logic"
  | "C_stateful_workflow"
  | "D_irreversible";

export interface ShapeTestObligation {
  description: string;
  paths: string[];
  expectedAutomated: string[];
  expectZeroMockBloat?: boolean;
  maxTestToCodeRatio?: number;
  requireBehavioralIntegration?: boolean;
  emitHumanChecklistWhenExternal?: boolean;
  mandatoryHumanOwnerReview?: boolean;
  requiredHumanChecks?: string[];
}

export interface PolicySet {
  policyDigest: string;
  controlPlanePatterns: string[];
  lowAllowlist: LowAllowRule[];
  highPathPatterns: HighPathRule[];
  highLineTriggers: LineTriggerRule[];
  sizeThresholds: {
    lowMaxLines: number;
    mediumMaxLines: number;
  };
  conventions: ConventionRule[];
  domains: Record<string, DomainPool>;
  codeownersPools: Record<string, string[]>;
  testObligations?: Partial<Record<ChangeShape, ShapeTestObligation>>;
}

export interface GuardVerdict {
  guardTier: Tier;
  touchedControlPlane: string[];
  reasons: string[];
}

export interface FloorVerdict {
  floorTier: Tier;
  baseTier: Tier;
  changedLines: number;
  matchedRuleIds: string[];
  reasons: string[];
}

export interface ContextSlice {
  touchedPaths: string[];
  shapes: ChangeShape[];
  prodChangedLines: number;
  testChangedLines: number;
  testToCodeRatio: number;
  mockSignalCount: number;
  assertionSignalCount: number;
  exportedSymbols: string[];
}

export interface JudgeInput {
  policyDigest: string;
  baseTier: Tier;
  manifest: DiffManifest;
  slice: ContextSlice;
  allowedConventionIds: string[];
  conventions?: readonly ConventionRule[];
  testObligations?: Partial<Record<ChangeShape, ShapeTestObligation>>;
}

export interface JudgeVerdict {
  provider: string;
  model: string;
  convTier: Tier;
  citedConventionIds: string[];
  testTier: Tier;
  testBloat: boolean;
  humanChecks: string[];
  blastTier: Tier;
  reasons: string[];
}

export interface JudgeRunOptions {
  signal?: AbortSignal;
}

export type JudgeRunner = (
  input: JudgeInput,
  options?: JudgeRunOptions
) => Promise<string | JudgeVerdict> | string | JudgeVerdict;

export interface ConfiguredJudge {
  readonly provider: string;
  readonly model: string;
  readonly run: JudgeRunner;
}

export type AnyJudge = JudgeRunner | ConfiguredJudge;

export type RatchetStatus =
  | "evaluated"
  | "skipped_already_high"
  | "awaiting_dispatch"
  | "failed_closed";

export interface RatchetVerdict {
  status: RatchetStatus;
  llmTier: Tier | null;
  modelsRun: string[];
  citedConventionIds: string[];
  testBloat: boolean;
  humanChecks: string[];
  reasons: string[];
  /** Candidate and policy envelope binding this verdict to a single immutable evaluation context. */
  baseSha?: string;
  headSha?: string;
  mergeCommitSha?: string;
  policyDigest?: string;
  baseTier?: Tier;
}

export interface ChecksEvidence {
  workflowShaTrusted: boolean;
  conclusion: "success" | "failure" | "cancelled" | "skipped" | "missing";
  /** Actual merge commit SHA observed on the completed checks job (never copied blindly from expected). */
  testedSha?: string;
  testedBaseSha?: string;
  testedHeadSha?: string;
}

export interface PriorAttempt {
  baseSha: string;
  headSha: string;
  policyDigest: string;
  llmTier: Tier | null;
}

export interface HumanApproval {
  reviewer: string;
  headSha: string;
  state: "APPROVED" | "CHANGES_REQUESTED" | "DISMISSED" | "COMMENTED";
  isBot?: boolean;
  isAuthor?: boolean;
  isPeer?: boolean;
  isCodeowner?: boolean;
}

export type Lane = "show" | "ask-peer" | "ask-owner" | "blocked";

export interface ClearanceReceipt {
  schemaVersion: 1;
  baseSha: string;
  headSha: string;
  mergeCommitSha: string;
  policyDigest: string;
  authorTier: Tier | null;
  guardTier: Tier;
  floorTier: Tier;
  baseTier: Tier;
  ratchetStatus: RatchetStatus;
  currentLlmTier: Tier | null;
  effectiveLlmTier: Tier | null;
  finalTier: Tier;
  modelsRun: string[];
  checksAccepted: boolean;
  lane: Lane;
  /** Never "neutral" or "skipped" because GitHub treats those as passing required status checks. */
  clearanceConclusion: "success" | "failure";
  matchedRuleIds: string[];
  citedConventionIds: string[];
  humanChecks: string[];
  reviewerPool: string[];
  reasons: string[];
}
