---
name: verify-pi-swarm-suite
description: "Verify pi-swarm-suite extension end-to-end: typecheck, fast test suites, prompt diagnosis, scripted dogfooding, and hostile redteam scenarios in a sandbox."
disable-model-invocation: true
---

# Verify pi-swarm-suite

This project-local skill drives and verifies `pi-swarm-suite` (the multi-agent orchestration extension for `pi`) directly, safely, and deterministically.

## Safety & Isolation
- All end-to-end and dogfooding runs operate inside temporary isolated git repositories (`SELF` sandbox copies created in `/data/data/com.termux/files/usr/tmp/` or `$TMPDIR`).
- Scripted mock OpenAI-compatible HTTP servers (`scripts/e2e/harness.mjs`) are used: **no real tokens or API credits are spent**, and no external network calls are made.
- Agent worktrees and branches never touch or mutate the user's primary working branch without an explicit human `/swarm merge` invocation.

## 1. Doctor (Sanity Check)
Before driving features, verify that environment variables, TypeScript types, and prompt injection pass:

```bash
# 1. Check prompt injection & competitor detection without needing a model token
node scripts/diagnose-prompt.mjs

# 2. Typecheck clean
npm run typecheck
```
**Ready Signal**:
- `scripts/diagnose-prompt.mjs` prints `all checks passed` and exits `0`.
- `npm run typecheck` exits `0` with no diagnostics.

## 2. Launch / Test Harness
To drive targeted unit, git, and protocol features without running the entire 2.5-minute e2e suite:

```bash
# Targeted fast tests (unit, args, core, git helpers, custom roles)
npx vitest --run test/args.test.ts test/custom-roles-only.test.ts test/prompt.test.ts test/core.test.ts
```

## 3. Drive: Real Harness End-to-End Scenarios
Drive the actual `pi` extension using the scripted mock model harness:

### A. Dogfooding (Parallel Delegation on Own Repo)
Runs scenario `DF-01`: A lead agent defines a role and delegates two parallel reviews of this repo's source code inside an isolated git sandbox.
```bash
node scripts/dogfood.mjs --only DF-01
```
**Expected Output**:
`PASS DF-01 lead defines a role and delegates two parallel reviews of this repo's own source`
Report written to `reports/dogfood.md`.

### B. Red Team Security Guard (Path Traversal Rejection)
Runs scenario `RT-01`: Ensures malicious names in roles, teams, teammates, and workflow runs attempting path traversal are rejected.
```bash
node scripts/redteam.mjs --only RT-01
```
**Expected Output**:
`PASS RT-01 path traversal in role, team, teammate and workflow run names`
Report written to `reports/redteam.md`.

## 4. Evidence
- **Test Results**: Vitest terminal output and exit codes.
- **Dogfood Reports**: Markdown reports saved in `reports/dogfood.md`.
- **Redteam Reports**: Security scenario reports saved in `reports/redteam.md`.

## 5. Cleanup
Temporary sandboxes created by `scripts/dogfood.mjs` and `scripts/redteam.mjs` are automatically purged upon scenario exit (unless `SWARM_KEEP_SANDBOX=1` is set).
To remove generated reports:
```bash
rm -rf reports/
```

## 6. Feature Map Index
See `features/README.md` and individual feature guides in `features/` for detailed journeys:
- `features/01-prompt-and-roles.md`: Role definition (`swarm_agent`) and system prompt injection.
- `features/02-delegate-parallel.md`: Subagent delegation (`swarm_delegate`) with worktree isolation.
- `features/03-team-lifecycle.md`: Team lifecycle (`swarm_team`), review gates, and merge queue.
- `features/04-security-and-scope.md`: Path traversal, scope enforcement, and red team defenses.
