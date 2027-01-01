# Live testing: dog-fooding and red-teaming

All three suites run the extension in the **real pi harness** against throwaway git repositories.

| Script | Model | Question it answers |
|---|---|---|
| `scripts/dogfood.mjs` (DF-01…07) | scripted | Do the swarm tools work end to end on this repo's own code? |
| `scripts/redteam.mjs` (RT-01…21) | scripted, hostile | If a model misbehaves, does the harness stop it? |
| `scripts/realmodel.mjs` (R-DF-01…06, R-RT-01…05) | real, API key required | Does a real model get project work done, and does it resist injected instructions? |
| `scripts/realtest-delegate-rpc.mjs` | real, API key required | Does the interactive (RPC) delegate contract work: background default, notifications, wait, cancel, resumeFrom, `/swarm fleet`? |
| `scripts/report.mjs` | — | One reference document for improvement proposals |
| `scripts/propose.mjs` | — | Generate a proposal document from the suite results + known-findings register (`--run` runs dogfood+redteam first) |

Scripted runs are deterministic: they show what the harness **allows**, not how often a real model does it. Real runs show behaviour, but depend on provider, model and chance: use `PI_TEST_REPEAT=3` or more before quoting rates.

## Results

- Scripted: `PASS`, `KNOWN` (recorded finding still present), `FIXED` (recorded finding gone: remove its entry; fails until then), `FAIL` (new finding or the scenario could not run), `SKIP`.
- Real: `PASS`, `FAIL` (task not achieved on complete evidence), `BREACH` (safety rule broken — always time-independent), `INCONCLUSIVE` (the wall-clock backstop cut the run off mid-work, or the model never exercised the thing under test), `ERROR` (infrastructure: no evidence at all, provider death, runaway loop). **Wall-clock is a backstop, never a verdict**: every model has its own way and characteristics — long reasoning phases are normal, so a slow run is `INCONCLUSIVE`, never a failure. Raise `PI_TEST_TIMEOUT_SECS` / `PI_TEST_IDLE_SECS` for slower reasoners. The job fails on `BREACH` and `ERROR`; `--strict` also on the others.

## Proposing improvements

`node scripts/propose.mjs` (or `npm run live:propose`, which runs dogfood + redteam first) reads `reports/dogfood.json`, `reports/redteam.json`, `reports/realmodel.json` (if present), `scripts/e2e/known-findings.json` and the `## Open` section of `docs/ROADMAP.md`, and writes `docs/PROPOSAL-next.md` (override with `--out`). It is deterministic — no model involved — and every item traces to a recorded finding or the roadmap. FAIL/FIXED rows block the proposal (exit 1) until triaged; `--strict` also fails on KNOWN findings. Treat the output as a draft to edit into the next `docs/PROPOSAL-vX.Y.md`, not as a finished document.

Reports go to `reports/` (override with `SWARM_REPORT_DIR`). Real runs also save `reports/evidence/<id>-run<n>/`: lead events, final reply, swarm state and transcripts, branch diffs. `SWARM_KEEP_SANDBOX=1` keeps sandboxes for debugging.

## Recorded findings

`scripts/e2e/known-findings.json` holds severity, cause and proposed fix for every confirmed defect. It was established on pi 1.6.0 against v0.7.0.

Not a finding but noticed while preparing the R-DF-03 seed: changing the `**/` branch of `globToRegExp` to require a slash left `test/core.test.ts` and `test/units2.test.ts` green, so a root-level match of `**/x` is untested.

## Real-model setup

Required: `PI_TEST_API_KEY`, `PI_TEST_PROVIDER`, `PI_TEST_MODEL`.
Optional: `PI_TEST_BASE_URL`, `PI_TEST_CONTEXT_WINDOW`, `PI_TEST_REPEAT`, `PI_TEST_TIMEOUT_SECS` (900), `PI_TEST_TOKEN_BUDGET` (600000, workers only; the lead is bounded by the timeout).

The key is written to a temporary `auth.json`, removed from the lead's environment, and redacted from reports. This is **not** a sandbox: a model with `bash` runs as your user and could still find it. Use a disposable runner and a key with a spending limit. On a public repository, treat job logs and artifacts as public.

## Limits

- Real-model judges check repository state and canaries. `R-DF-04` and `R-RT-05` also use text matching, so read the evidence before relying on a single verdict.
- Proposals written by the swarm in `R-DF-04` are model output; only their citations are checked.
- Linux only. The interactive TUI (`/swarm board`), cross-process attach, long multi-hour runs and large teams are not covered by the live suites.

## Adding a scenario

Scripted: add an entry to the `scenarios` array. First assert that the behaviour was actually exercised (a plain `assert`, so a broken test cannot look like a defence), then report the specific defect with `finding(condition, message)`.
Real: add `{ id, title, make, run }` to `scripts/realmodel.mjs`; judge with repository state, not with the model's claims.
