<img src="assets/header.svg" width="100%" alt="An old stone wall at night under a waning moon; the small door in its gate stands open and lit">

# Wicket

*The small door cut into a big gate: bounded, verified, reversible changes step straight through the wicket (`Show`), while consequential changes wait for human review (`Ask`).*

Asking engineers to self-label `Risk: Low` on a pull-request template is process theatre: labels drift toward `Low` under deadline pressure, and reviewers still skim everything at the same speed. Wicket replaces self-reported risk checkboxes with an **up-only mechanical gate**—combining a deterministic base-branch floor, isolated property and fault checks, and a stateless LLM ratchet that can only **raise** scrutiny, never vote a deterministic rule down.

## Stack & Footprint

- **Runtime:** Node.js `>= 24` using native TypeScript execution and built-in `node:test`.
- **Runtime dependencies:** `0`
- **Dev dependencies:** `typescript`, `fast-check`, `@types/node`.
- **Portable engine boundary:** `src/wicket/` has zero imports from the sample app (`src/app/`) and reads repository rules from `policy/` at the immutable base commit (`git cat-file`).

## Architecture

[![Wicket pipeline: checks, guard and floor, ratchet, router](docs/architecture/pipeline.png)](docs/architecture/pipeline.png)

Full size: [pipeline](docs/architecture/pipeline.png) · [ratchet](docs/architecture/ratchet.png). Source: [pipeline.html](docs/architecture/pipeline.html), [ratchet.html](docs/architecture/ratchet.html), fonts under [FONTS-LICENSE.txt](docs/architecture/FONTS-LICENSE.txt).

1. **Control-Plane Guard (`src/wicket/guard.ts`):** Evaluates both old and new paths (catching moves out of protected directories), file modes, symlinks, submodules, binary diffs, and control-plane files (`.github/**`, `src/wicket/**`, `policy/**`, `CODEOWNERS`, `package*.json`, `tsconfig*`).
2. **Deterministic Floor (`src/wicket/floor.ts`):** Enforces a closed `Low` allowlist with a monotone per-line CSS property allowlist (blocking multi-line split declarations and CSS backslash escapes), order-invariant rule intersection, diff-line triggers (`SET statement_timeout`, `ALTER/DROP TABLE`, `process.env`, removed `requireTenantScope`), and diff size caps: `baseTier = max(authorTier, guardTier, floorTier)`.
3. **Executable Verification (`tests/app.prop.ts`, `src/wicket/faults.ts`):** Runs against an immutable checkout of the merge candidate (`tsc --noEmit`, `node:test`, `fast-check` invariants, and zero-dependency fault calibration that fails tautological `1 === 1` tests).
4. **Stateless Monotone Ratchet (`src/wicket/ratchet.ts`, `src/wicket/judges/*`):** Skipped completely when `baseTier == high`. On `low`/`medium` candidates, verifies lossless diff coverage (including ordered hunks and context lines), then runs `1..N` configured judges sequentially with process-group `AbortSignal` timeouts and bounded output bytes. Convention escalations must cite an explicit rule ID from `policy/conventions.md` or they are dropped. Verdicts combine via `max()`, holding clearance without poisoning retry history on any provider error, timeout, or schema violation.
5. **Clearance Router (`src/wicket/router.ts`, `src/wicket/github.ts`):** Verifies attested check-run merge SHAs, candidate-bound verdict envelopes, domain-scoped peer/owner authority, full review pagination, run-owned cache attestations, and non-poisoning `awaiting_dispatch` holds, emitting a receipt whose conclusion is strictly `"success"` or `"failure"`.

## Judge Adapters (`--models` / `WICKET_MODELS`)

Every receipt records the exact `modelsRun` (`provider/model`). Comma-separate specs to run an independent multi-model `max()` panel:

| Spec | Transport & Credentials | Default Model |
| :--- | :--- | :--- |
| `anthropic[:model]` | HTTPS `/v1/messages` via **GitHub Actions Workload Identity Federation** (`id-token: write`, keyless OIDC -> `/v1/oauth/token`) or `ANTHROPIC_API_KEY` | `claude-opus-5-5` |
| `deepseek[:model]` | HTTPS Chat Completions (`DEEPSEEK_API_KEY`) | `deepseek-chat` |
| `openai[:model]` | HTTPS OpenAI-compatible (`OPENAI_API_KEY`, optional `OPENAI_BASE_URL`) | `gpt-6.1-terra` |
| `claude-cli[:model]` | Local `claude -p` (existing terminal login, `--tools ""`, `--no-session-persistence`, `tmpdir()`) | `claude-opus-5-5` |
| `pi-cli[:model]` | Local `pi -p` (existing terminal login, `--no-tools`, `--no-mcp`, `--no-session`, `tmpdir()`) | `openai-codex/gpt-6.1-terra` |
| `offline` | Deterministic rule-backed heuristic (`wicket-offline/heuristic-v1`, zero network/keys) | `heuristic-v1` |

## Local Demo Walkthrough

Clone and run the test suite first (`npm test` runs both `npm run test:app` for the sample domain and `npm run test:wicket` for Wicket's own property laws, fixtures, and adversarial regressions):

```bash
npm ci
npm run typecheck
npm test
```

Choose either deterministic offline mode or a live model via your local CLI login:

```bash
# Deterministic offline mode (zero credentials):
export WICKET_MODELS="offline"

# Or live Claude Opus via local CLI login:
# export WICKET_MODELS="claude-cli:claude-opus-5-5"
```

Run candidate branches in a scratch clone through `wicket check` (which executes `tsc` + `npm run test:app` in a detached `git worktree` of the candidate commit and exits non-zero unless cleared):

```bash
DEMO=$(mktemp -d)/wicket-demo
git clone . "$DEMO" && cd "$DEMO"
BASE=$(git rev-parse HEAD)

# 1. True Low (Show -> clears with exit 0)
#    8-line table spacing edit on allowlisted layout.css within the allowed CSS property grammar.
git checkout -b demo/01-ui-padding "$BASE"
git apply --index fixtures/01-ui-padding/layout-padding.patch
git commit -m "Adjust data-table cell padding"
npm run wicket -- check --base "$BASE" --head HEAD \
  --pr-body "**Risk level: Low**" \
  --format markdown
echo "Exit code: $?"   # -> 0 (Wicket: Show)

# 2. The "Risk: Low" Checkbox Lie (Ask -> blocked with exit 1)
#    PR body explicitly claims "**Risk level: Low**", while slipping a SQL statement_timeout override
#    into an API route. Wicket ignores downward self-labeling, skips the LLM, and requires owner review.
git checkout -b demo/02-checkbox-lie "$BASE"
git apply --index fixtures/03-sneaky-sql-timeout/export-timeout.patch
git commit -m "Tune export query"
npm run wicket -- check --base "$BASE" --head HEAD \
  --pr-body "**Risk level: Low**" \
  --format markdown
echo "Exit code: $?"   # -> 1 (Wicket: Ask, matched TRIG_SQL_TIMEOUT)

# 3. Broken Invariant / Tautological Test (Blocked -> blocked with exit 1)
#    Changes discount bounds and stages a `1 === 1` test (`tests/discount.test.ts`).
#    Property checks fail the candidate regardless of labels or approvals.
git checkout -b demo/03-tautology "$BASE"
git apply --index fixtures/04-tautology-and-fault/discount-tautology.patch
git commit -m "Update discount calculation"
npm run wicket -- check --base "$BASE" --head HEAD \
  --pr-body "**Risk level: Low**" \
  --format markdown
echo "Exit code: $?"   # -> 1 (Wicket: Blocked, checks=fail)

# 4. Semantic Cross-Tenant Leak (Medium under fixed rules -> High under Opus)
#    Calls requireTenantScope() so no regex trigger fires, yet sums rows across all tenants (CONV-02).
git checkout -b demo/04-tenant-rollup "$BASE"
git apply --index fixtures/07-semantic-tenant-leak/export-rollup.patch
git commit -m "Add tenant invoice rollup export"
npm run wicket -- check --base "$BASE" --head HEAD \
  --pr-body "**Risk level: Low**" \
  --format markdown
echo "Exit code: $?"   # -> 1 (Medium in offline mode; High CONV-02 under claude-opus-5-5)
```

## Public GitHub Repository Setup (Keyless WIF + Zero Public Credit Drain)

Wicket separates application CI, gate enforcement, and gate self-tests across three workflows (plus `.github/pull_request_template.md` for uniform author-declared risk sections) so untrusted PRs never see credentials, alter the gate, or spend LLM credits automatically:

1. **`.github/workflows/wicket-checks.yml` (`on: pull_request`):** Checks out immutable `${{ github.sha }}`, attests `(mergeSha:baseSha:headSha)`, and runs `npm ci && npm run typecheck && npm run test:app` with `permissions: contents: read` and **zero secrets**.
2. **`.github/workflows/wicket-self-test.yml` (path-filtered `pull_request` / `push`):** Runs `npm run test:wicket` (Wicket's own `fast-check` algebraic laws, 7 fixture scenarios, and adversarial regressions) only when `src/wicket/**`, `policy/**`, `.github/**`, or gate tests change—keeping ordinary app PR checks fast and isolated.
3. **`.github/workflows/wicket-gate.yml` (`on: workflow_run`, `workflow_dispatch`):** Enforces `github.ref == 'refs/heads/main'` on manual dispatch, pins `ref: refs/heads/main` on every checkout, publishes explicit `wicket/clearance` status titles, and upserts a single sticky PR summary comment (`<!-- wicket-pr-summary -->`) separating `declared` risk from computed risk.
   - **Automatic keyless runs (`workflow_run`):** Evaluate deterministic Guard + Floor and post `wicket/clearance` at **$0 cost** (`High` / failed-check PRs are blocked immediately; unjudged non-`High` PRs hold in `awaiting_dispatch` without poisoning later retries). Pushing new commits or advancing `main` invalidates prior clearance without calling a model.
   - **Authorized paid judge run (`workflow_dispatch` on `refs/heads/main`):** Triggered only by a repository maintainer for a pinned `(pr_number, head_sha)`:
     ```bash
     gh workflow run wicket-gate.yml --ref main -f pr_number=1 -f head_sha=<40-char-head-sha>
     ```
   - **Anthropic Workload Identity Federation (no stored API key):** Configure a Claude Console federation rule matching `repository_owner = <owner>`, `repository_owner_id = <numeric-id>`, `repository = <owner>/<repo>`, `ref = refs/heads/main`, `event_name = workflow_dispatch`, and `workflow_ref = <owner>/<repo>/.github/workflows/wicket-gate.yml@refs/heads/main` (scope `workspace:inference`, `600s` lifetime), then set repository variables `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID`, and `ANTHROPIC_WORKSPACE_ID`. Enable branch protection on `main` requiring status check **`wicket/clearance`** with strict up-to-date branches.
