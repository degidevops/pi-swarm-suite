# Feature: Delegate & Worktrees

## Sub-features
- Parallel task execution via `swarm_delegate`.
- Sequential pipelines (`chain: true`).
- Git worktree isolation for tasks modifying code (`worktree: true`).
- Anti-forkbomb guard: child processes inherit `PI_SWARM_DEPTH >= 1` and cannot spawn swarms.

## Driving It

### 1. Scripted Dogfood Test (Real Pi Harness)
Preconditions: Node.js and dependencies installed.
Command:
```bash
node scripts/dogfood.mjs --only DF-01
```
Expected result:
- `DF-01` passes.
- Two workers run in parallel under an isolated git sandbox.
- Evidence recorded in `reports/dogfood.md`.

### 2. Targeted Delegate e2e Tests
Command:
```bash
npx vitest --run test/e2e.test.ts -t "e2e: delegate"
```
Expected result:
- Runs workers in parallel as depth-1 children.
- Isolates writing tasks in a worktree branch without modifying `main`.
- Properly calculates and attributes token costs.

## Failure Journeys / Gotchas
- **Child process recursion**: If a worker attempts to call `swarm_delegate`, the tool is not registered at `PI_SWARM_DEPTH >= 1`.
- **Failing worker**: If a worker exits with an error or fails, `swarm_delegate` does not throw an uncaught exception; it reports the failure in the tool response text.
