# Feature: Team Lifecycle & Review

## Sub-features
- Coordinated teammates with shared task store and dependencies.
- Non-blocking background team runs (`background: true`) keeping the lead agent free.
- Event-driven lead supervision wakes (`supervisionWake` on `task_completed`, `task_failed`, `plan_ready`) carrying an inspection packet (action summary + task branch git diff).
- Lead intervention ladder: steering (`action: message`), task reassignment (`action: reassign`), and safe-resumable worker abort (`action: abort_worker`).
- Steerable RPC workers mid-flight.
- File-ownership scope enforcement (`src/core/scope.ts`).
- Configurable shell gates (`src/core/gates.ts`).
- Independent code reviewer pass (`src/core/review.ts`).
- Human-only merge gate (`/swarm merge <team>`) via scratch worktrees and rollback on gate failures.

## Driving It

### 1. Targeted Team & Supervision e2e Tests
Command:
```bash
npx vitest --run test/e2e.test.ts test/supervision.test.ts -t "e2e: team|supervision"
```
Expected result:
- Builds dependent tasks, chains branches, runs gates, and merges only on human command.
- Wakes the lead with an inspection packet upon checkpoint and handles intervention ladder actions (`reassign`, `abort_worker`).
- Enforces file-ownership scope and retries with feedback when a worker breaches scope.
- Rejects a change when the independent reviewer returns `FAIL`, and accepts after a fix is made.
- Stops at the token/cost budget and leaves unfinished tasks in a resumable state.

### 2. Git Merge Queue & Conflict Resolution Tests
Command:
```bash
npx vitest --run test/git.test.ts -t "merge queue"
```
Expected result:
- Conflicting branches leave the user's primary branch untouched.
- Fast-forwards clean work without data loss.

## Failure Journeys / Gotchas
- **Gate Failure**: If a shell gate fails, the task retries up to `maxAttempts`. If it still fails, the task is marked `failed` and dependent tasks become `blocked`.
- **Merge Conflicts**: Agents never resolve merge conflicts directly onto the user branch; `/swarm merge` sets up a clean integration worktree and safely aborts if unresolvable conflicts arise.
