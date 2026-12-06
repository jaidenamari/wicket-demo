# Fixtures

Seven end-to-end pull-request scenarios exercised by `tests/fixtures.test.ts` through `routeCandidate` against the repository's `policy/` rules.

Each numbered directory holds real `git diff` patches. `cases.json` names the base commit (`baseSha`) they apply to and lists the cases built from them:

- `patch`: path relative to `fixtures/`. A case may reuse a patch from another directory.
- `checks`: execution check evidence passed to `routeCandidate`. When omitted, the workflow is trusted and `conclusion` is `success`.
- `judges`: stand-in ratchet judges, evaluated in order. `{"tiers": "low"}` returns that tier across conventions, tests, and blast; `{"verdict": {...}}` overrides individual fields; `{"raw": "text"}` returns raw text to test parser fail-closed behavior; `{"hang": true}` never resolves to test subprocess/promise timeouts.
- `timeoutMs`: optional per-case judge deadline.
- `expect`: expected `ClearanceReceipt` fields, plus `matchedRuleIds` (subset check), `reasonPrefixes` (prefix check), and `judgeCalls` (invocation count check).

`tests/fixtures.test.ts` also verifies via `git apply --cached --check` against `baseSha` that every `.patch` file applies cleanly to a real tree, ensuring fixtures cannot drift into impossible diffs.
