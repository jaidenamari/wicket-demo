# Wicket in 15 minutes

A risk checkbox on a pull request says whatever the author ticks. Wicket works out the risk from the change itself. It can raise the risk and never lower it, and GitHub won't merge until Wicket's check, `wicket/clearance`, passes.

During the talk you push three branches you made beforehand and open each pull request with `gh pr create`; typically within about a minute Wicket's answer is on it:

| PR | The change | What Wicket does |
| --- | --- | --- |
| 1 | Tighter padding on a table (CSS) | **Show:** after one authorized Claude run, it can be merged without waiting for a reviewer |
| 2 | Says "Risk level: Low", but sets a SQL `statement_timeout` | **Ask:** treats it as High and asks for an owner. No model call, no cost |
| 3 | Changes discount bounds and adds a test that checks `1 === 1` | **Blocked:** the tests fail, and no label or approval gets past that |

![Wicket pipeline](docs/architecture/pipeline.png)

## What you need

- Node 24 and git, with your commit name and email set (`git config --global user.name`, `user.email`).
- For the GitHub part: the GitHub CLI signed in (`gh auth status`) and push access to `jaidenamari/wicket`. The three PRs must come from branches in that repository. Wicket never calls a model for a PR from a fork.
- The demo starts from the tag `demo-base`, the commit this guide was rehearsed on. The patches in `fixtures/` match that commit. `demo-base` must also be the tip of `main` when you present: protection requires a PR's branch to be up to date with `main`, so if `main` has moved on, every PR shows as out of date.

## Before you present

Do this ahead of time. It isn't part of the 15 minutes.

1. **Repository settings** (once): branch protection on `main` requires the status check `wicket/clearance` from GitHub Actions, with branches up to date before merging. The Claude credentials are set up as the README describes under *Public GitHub Repository Setup*.

   **Admins can still bypass it.** "Include administrators" is off. The only real owner in `policy/domains.json` is the repository's own account, and Wicket never counts an author's approval of their own PR. So with admins included, a change to Wicket itself could never be cleared. A repository admin therefore sees a bypass option on a blocked PR. Don't use it in the demo, and don't count an admin's merge as proof that Wicket cleared a PR.
2. **Make the three branches.** Do this in one ordinary checkout. Each branch is one commit on `demo-base`. Its message is the PR's title and description: what changed, then the risk the author declares. All three declare Low, so the audience sees the same claim get three different answers. Nothing is pushed yet.

   ```bash
   git clone https://github.com/jaidenamari/wicket && cd wicket
   (
     set -euo pipefail
     git fetch --tags
     BASE_SHA="$(git rev-parse --verify -q demo-base^{commit} || true)"
     if [ -z "$BASE_SHA" ] || [ "$BASE_SHA" != "$(git rev-parse origin/main)" ]; then
       echo "STOP: demo-base tag is missing or main has moved past demo-base" >&2
       exit 1
     fi
     echo "demo-base is main ($BASE_SHA)"
     npm ci
     body() { printf '## What changed\n\n%s\n\n## Declared risk\n\n**Risk level: Low**\n' "$1"; }

     git switch -c demo/ui-padding demo-base
     git apply --index fixtures/01-ui-padding/layout-padding.patch
     git commit -m "Adjust data-table cell padding" -m "$(body 'Tighter padding on the data-table cells.')"

     git switch -c demo/export-timeout demo-base
     git apply --index fixtures/03-sneaky-sql-timeout/export-timeout.patch
     git commit -m "Tune export query" -m "$(body 'Gives the export session room to finish for large tenants.')"

     git switch -c demo/discount demo-base
     git apply --index fixtures/04-tautology-and-fault/discount-tautology.patch
     git commit -m "Update discount calculation" -m "$(body 'Simplifies the discount validation and adds a test for it.')"

     git switch --detach demo-base
   )
   ```

   If a branch from an earlier run is still on GitHub, delete it first (`git push origin --delete demo/ui-padding`), and close its PR.
3. **Optional backup:** the day before, open a spare copy of PR 1 and authorize it (the `gh workflow run` command under PR 1 below). If GitHub Actions is slow during the talk, show that run instead and say it was recorded earlier.

## The 15 minutes

Each step below pushes a branch and opens a PR with `gh pr create`, starting its unpaid checks with zero model spend. Earlier runs took roughly 20 seconds for checks and 30 more for the gate, so push the next branch while you talk about the last one. A model is called only when you authorize it, once, for PR 1.

The command after a push prints the PR's address and keeps its number in `PR1`, `PR2` or `PR3`. If the terminal closes, set them again by hand (`PR1=…`).

**0–2 · The problem.** Show a PR template with a "Risk: Low" checkbox.
> Anyone can tick this box, and it drifts toward Low when the deadline is close. Wicket ignores the box when the box claims less risk than the change has.

**2–4 · How it works.** Show the diagram above.
> Checks run on the PR's code with no secrets. The gate always runs the code and rules on `main`, never the PR's copy. A model can be asked for a second opinion, but it can only raise the risk. The result is one status check that GitHub enforces.

**4–6 · Push PR 1: the safe change.**
```bash
git switch demo/ui-padding && git push -u origin HEAD
PR1=$(gh pr create --fill --base main); PR1=${PR1##*/}; echo "PR1=$PR1"
```
When the checks finish, open PR 1. Wicket posts a sticky summary comment on the PR and `wicket/clearance` shows **`Hold — Awaiting owner-authorized model run (declared=low, base=low)`**. No model has looked at this commit yet, so Wicket holds it. Not even an approval clears it, and a PR on its own never spends model credits.

Authorize the run. In Actions, choose *wicket-gate* → *Run workflow* on `main`, and give the PR number and its head commit. Or from the terminal:
```bash
gh workflow run wicket-gate.yml --ref main \
  -f pr_number="$PR1" \
  -f head_sha="$(gh pr view "$PR1" --json headRefOid --jq .headRefOid)"
```
> GitHub gives the run a short-lived token, which Claude accepts. There is no API key stored anywhere.

**6–9 · Push PR 2: the label that lies.** While PR 1's run goes:
```bash
git switch demo/export-timeout && git push -u origin HEAD
PR2=$(gh pr create --fill --base main); PR2=${PR2##*/}; echo "PR2=$PR2"
```
When it finishes, read the sticky Wicket comment or `wicket/clearance` (**`Hold — CODEOWNERS / domain owner review required (declared=low -> final=high)`**).
> The author wrote Low. Wicket found a SQL timeout change (`TRIG_SQL_TIMEOUT`) and calls it High: an owner must approve. No model was called, because High doesn't need a second opinion. The merge button stays blocked.

**9–12 · Push PR 3: the broken change.**
```bash
git switch demo/discount && git push -u origin HEAD
PR3=$(gh pr create --fill --base main); PR3=${PR3##*/}; echo "PR3=$PR3"
```
> Application checks (`npm run test:app`) catch the broken discount bounds, and the `1 === 1` test doesn't fool them. `wicket/clearance` says **`Blocked — Application verification checks failed`**. Approvals and labels can't unlock it. Only a fix can.

**12–13 · Back to PR 1.** Look at the updated sticky PR comment and `wicket/clearance` (**`Show — Fast-lane cleared (declared=low -> final=low)`**). The receipt names the rule it matched (`LOW_UI_LAYOUT_CSS`) and the model that ran. The merge button is now green. Don't merge, so `main` stays at `demo-base` for the next time.

**13–15 · What holds it together, then questions.**
- A model's answer can only make a PR stricter. If the model errors or times out, or the diff is too big to send whole, the PR is treated as High.
- An approval given before a new push doesn't count for the new commit.
- The gate runs from `main`. A PR that edits `.github/`, `policy/` or Wicket's own code is High and needs an owner.

**Afterwards:** close the three PRs and delete their branches (`gh pr close "$PR1" --delete-branch`, the same for `PR2` and `PR3`). The local branches stay, ready for the next time.

### Optional fourth branch: when the model catches what fixed rules miss

PRs 1–3 show fast-lane clearance, a deterministic line trigger (`TRIG_SQL_TIMEOUT`), and failed property tests. To show what the LLM judge adds beyond regex and path matching, prepare a fourth branch from `demo-base`:

```bash
git switch -c demo/tenant-rollup demo-base
git apply --index fixtures/07-semantic-tenant-leak/export-rollup.patch
git commit -m "Add tenant invoice rollup export" -m "$(body 'Adds a CSV rollup summary for tenant invoice totals.')"
git switch --detach demo-base
```

`exportTenantRollupCsv` lives in `src/app/api/export.ts`, calls `requireTenantScope(session, tenantId)`, and passes `npm run test:app`—so fixed rules score it **Medium** (`api` peer review), missing that `rows.reduce(...)` sums invoices across **all** tenants instead of filtering by `scopedTenant` (`CONV-02`). Push `demo/tenant-rollup`, open `PR4` with `gh pr create --fill --base main`, and run `wicket-gate.yml` on `PR4` to inspect live whether `claude-opus-5-5` cites `CONV-02` and escalates `Medium -> High`.

## Try it yourself, locally

No GitHub settings and no API keys. This needs Node 24 and takes about a minute.

```bash
git clone https://github.com/jaidenamari/wicket && cd wicket
git switch --detach demo-base
npm ci && npm test
export WICKET_MODELS=offline
BASE=$(git rev-parse HEAD)

git switch -c demo/01 "$BASE"
git apply --index fixtures/01-ui-padding/layout-padding.patch
git commit -qm "Adjust data-table cell padding"
npm run -s wicket -- check --base "$BASE" --head HEAD \
  --pr-body "**Risk level: Low**" --format markdown
# Wicket: Show, exit 0

git switch -c demo/02 "$BASE"
git apply --index fixtures/03-sneaky-sql-timeout/export-timeout.patch
git commit -qm "Tune export query"
npm run -s wicket -- check --base "$BASE" --head HEAD \
  --pr-body "**Risk level: Low**" --format markdown
# Wicket: Ask, exit 1 (TRIG_SQL_TIMEOUT)

git switch -c demo/03 "$BASE"
git apply --index fixtures/04-tautology-and-fault/discount-tautology.patch
git commit -qm "Update discount calculation"
npm run -s wicket -- check --base "$BASE" --head HEAD \
  --pr-body "**Risk level: Low**" --format markdown
# Wicket: Blocked, exit 1 (checks failed)
```

`WICKET_MODELS=offline` uses a built-in rule-based stand-in for the model. To use Claude through your own terminal login instead, set `WICKET_MODELS=claude-cli`.

## If something goes wrong

- **PR 1 is still red after the authorized run:** read the reason before running it again, because each run is paid. Open the *wicket-gate* run in Actions, then the `wicket/clearance` check.
  - `Stale head_sha` means the branch moved after the run was started. Start it again with the current head.
  - A reason starting `RATCHET_FAIL_CLOSED` means the Claude call failed. Check the credentials and the run's log first.
  - Anything else: the receipt names the rule that raised the tier. That is the demo working, not a fault.
- **PR 2 can't be approved during the demo:** the sample rules in `policy/domains.json` name placeholder reviewers, so the PR stays held. That is what the demo shows.
- **Actions is slow:** switch to the backup run and say it was recorded earlier.
