# Wicket

*The small door cut into a big gate: bounded, verified, reversible changes step straight through the wicket (`Show`), while high-blast-radius changes wait for human review (`Ask`).*

Wicket is a pull-request risk router and verification gate designed for high-velocity teams where code generation outpaces human diff-reading bandwidth, without dropping human accountability on irreversible paths.

## Minimal Footprint

- **Runtime:** Node.js `>= 24` (`Node 24` / `Node 26 LTS`) using native TypeScript execution and built-in `node:test`.
- **Runtime dependencies:** `0`
- **Dev dependencies:** `typescript` and `fast-check` (`@types/node` for Node types).
- **Package-ready boundary:** `src/wicket/` imports nothing from the sample application (`src/app/`) and reads repository rules from `policy/`, making the engine drop-in portable to existing repositories.

## Quick Start

```bash
npm ci
npm run typecheck
npm test

# Evaluate a commit range locally (default offline rule-backed judge):
npm run wicket -- route --base HEAD~1 --head HEAD --format markdown

# Run with a multi-model monotone max panel (e.g. Anthropic + OpenAI or local Ollama):
WICKET_MODELS="anthropic:claude-sonnet-4-5,openai:gpt-5-mini" npm run wicket -- route --base HEAD~1 --head HEAD
```

## Architecture

1. **Control-Plane Guard (`src/wicket/guard.ts`):** Runs from trusted `base` code. Inspects both old and new paths (catching moves out of protected directories), mode changes, symlinks, submodules, binaries, truncated diffs, and control-plane files (`.github/**`, `src/wicket/**`, `policy/**`, `CODEOWNERS`, `package*.json`, `tsconfig*`).
2. **Deterministic Floor (`src/wicket/floor.ts`):** Evaluates a closed `Low` allowlist (`src/app/ui/styles/{layout,tokens}.css`, `src/app/billing/styles/receipt-print.css`), all-match `max()` precedence, SQL/env/tenant-guard diff triggers, and diff size thresholds to compute `baseTier = max(authorTier, guardTier, floorTier)`.
3. **Executable Verification (`tests/app.prop.ts`, `src/wicket/faults.ts`):** Runs in an isolated zero-secret CI job against the merge candidate (`tsc --noEmit`, `node:test`, `fast-check` property/fuzz invariants, and zero-dependency fault calibration to catch tautological tests).
4. **Stateless Monotone Ratchet (`src/wicket/{slicer,ratchet}.ts`, `src/wicket/judges/*`):** Invoked only when `baseTier < High`. Extracts deterministic AST and test-to-code metrics first, then runs `1..N` configured `stdin -> stdout` model adapters across repository conventions (strictly grounded in `policy/conventions.md` rule IDs), practical test obligations (flagging mock bloat and listing concrete manual checks where property testing stops), and blast radius/reversibility. Verdicts combine via `max()`, failing closed to `High` on any error or malformed output.
5. **Clearance Router (`src/wicket/router.ts`):** Enforces sticky anti-grade-shopping across retries on the same `(baseSha, headSha, policyDigest)`, requires positive check verification, and emits a candidate-bound `Show` or `Ask` receipt with a `2+` reviewer pool (`policy/domains.json`).
