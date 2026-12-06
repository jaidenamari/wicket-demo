# Wicket in 15 minutes

A risk checkbox on a pull request says whatever the author ticks. Wicket works out the risk from the change itself. It can raise the risk and never lower it, and GitHub won't merge until Wicket's check, `wicket/clearance`, passes.

This demo shows three pull requests:

| PR | The change | What Wicket does |
| --- | --- | --- |
| 1 | Tighter padding on a table (CSS) | **Show:** after one authorized Claude run, it can be merged without waiting for a reviewer |
| 2 | Says "Risk level: Low", but sets a SQL `statement_timeout` | **Ask:** treats it as High and asks for an owner. No model call, no cost |
| 3 | Changes discount bounds and adds a test that checks `1 === 1` | **Blocked:** the tests fail, and no label or approval gets past that |

![Wicket pipeline](docs/architecture/pipeline.png)

## What you need

- Node 24 and git, with your commit name and email set (`git config --global user.name`, `user.email`).
- For the GitHub part: the GitHub CLI signed in (`gh auth status`) and push access to `jaidenamari/wicket`. The three PRs must come from branches in that repository. Wicket never calls a model for a PR from a fork.
- The demo starts from the tag `demo-base`, the commit this guide was rehearsed on. The patches in `fixtures/` match that commit. They may not apply to a later `main`.

## Before you present

Do this ahead of time. It isn't part of the 15 minutes.

1. **Repository settings** (once): branch protection on `main` requires the status check `wicket/clearance` from GitHub Actions, with branches up to date before merging. The Claude credentials are set up as the README describes under *Public GitHub Repository Setup*.

   **Admins can still bypass it for now.** "Include administrators" is off until a real account is listed as an owner in `policy/domains.json`. Until then, a repository admin sees a bypass option on a blocked PR. Don't use it in the demo, and don't count an admin's merge as proof that Wicket cleared a PR.
2. **Open the three pull requests.** Each `gh pr create` prints the PR's address. The last part of it is the number, which is kept in `PR1`, `PR2` and `PR3`.

   ```bash
   git clone https://github.com/jaidenamari/wicket && cd wicket
   git fetch --tags

   git switch -c demo/ui-padding demo-base
   git apply --index fixtures/01-ui-padding/layout-padding.patch
   git commit -m "Adjust data-table cell padding"
   git push -u origin demo/ui-padding
   PR1=$(gh pr create --base main --title "Adjust data-table cell padding" \
     --body "Tighter cell padding on the data table."); PR1=${PR1##*/}

   git switch -c demo/export-timeout demo-base
   git apply --index fixtures/03-sneaky-sql-timeout/export-timeout.patch
   git commit -m "Tune export query"
   git push -u origin demo/export-timeout
   PR2=$(gh pr create --base main --title "Tune export query" \
     --body "**Risk level: Low** — small query tweak"); PR2=${PR2##*/}

   git switch -c demo/discount demo-base
   git apply --index fixtures/04-tautology-and-fault/discount-tautology.patch
   git commit -m "Update discount calculation"
   git push -u origin demo/discount
   PR3=$(gh pr create --base main --title "Update discount calculation" \
     --body "**Risk level: Low**"); PR3=${PR3##*/}

   echo "PR1=$PR1 PR2=$PR2 PR3=$PR3"
   ```

   Write the three numbers down. A new terminal won't have them, and you can set them again with `PR1=…`. Wait until every PR shows its checks as finished.
3. **Optional backup:** the day before, open a spare copy of PR 1 and authorize it (step 2 of PR 1 below). If GitHub Actions is slow during the talk, show that run instead and say it was recorded earlier.

## The 15 minutes

**0–2 · The problem.** Show a PR template with a "Risk: Low" checkbox.
> Anyone can tick this box, and it drifts toward Low when the deadline is close. Wicket ignores the box when the box claims less risk than the change has.

**2–4 · How it works.** Show the diagram above.
> Checks run on the PR's code with no secrets. The gate always runs the code and rules on `main`, never the PR's copy. A model can be asked for a second opinion, but it can only raise the risk. The result is one status check that GitHub enforces.

**4–8 · PR 1: the safe change.**
1. Open PR 1. `wicket/clearance` is failing with `RATCHET_AWAITING_AUTHORIZED_DISPATCH`: no model has looked at this commit yet, so Wicket holds it. Not even an approval clears it. A PR on its own never spends model credits.
2. Authorize the run. In Actions, choose *wicket-gate* → *Run workflow* on `main`, and give the PR number and its head commit. Or from the terminal:
   ```bash
   gh workflow run wicket-gate.yml --ref main \
     -f pr_number="$PR1" \
     -f head_sha="$(gh pr view "$PR1" --json headRefOid --jq .headRefOid)"
   ```
   > GitHub gives the run a short-lived token, which Claude accepts. There is no API key stored anywhere.
3. When it finishes, open the `wicket/clearance` check. The receipt says **Show**, the rule it matched (`LOW_UI_LAYOUT_CSS`) and the model that ran. The merge button is now green. Don't merge: the PR is there for the next demo.

**8–11 · PR 2: the label that lies.**
Open the `wicket/clearance` check.
> The author wrote Low. Wicket found a SQL timeout change (`TRIG_SQL_TIMEOUT`) and calls it High: an owner must approve. No model was called, because High doesn't need a second opinion. The merge button stays blocked.

**11–13 · PR 3: the broken change.**
> The property tests catch the broken discount bounds, and the `1 === 1` test doesn't fool them. Wicket says **Blocked**. Approvals and labels can't unlock it. Only a fix can.

**13–15 · What holds it together, then questions.**
- A model's answer can only make a PR stricter. If the model errors or times out, or the diff is too big to send whole, the PR is treated as High.
- An approval given before a new push doesn't count for the new commit.
- The gate runs from `main`. A PR that edits `.github/`, `policy/` or Wicket's own code is High and needs an owner.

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
npm run -s wicket -- check --base "$BASE" --head HEAD --format markdown
# Wicket: Show, exit 0

git switch -c demo/02 "$BASE"
git apply --index fixtures/03-sneaky-sql-timeout/export-timeout.patch
git commit -qm "Tune export query"
npm run -s wicket -- check --base "$BASE" --head HEAD \
  --pr-body "**Risk level: Low** — small query tweak" --format markdown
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
