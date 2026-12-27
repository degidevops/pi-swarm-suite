---
name: verify-formal-merge-queue
description: "Formally verify the pi-swarm-suite F-1 merge queue invariant (atomic branch updates, zero gate-failing or conflicted commits in user working branch, clean rollback) using TLA+ and TLC."
disable-model-invocation: true
---

# Formal Verification: F-1 Merge Queue Atomicity & Gate Invariant

This skill formally verifies that `pi-swarm-suite`'s merge queue guarantees transactional integrity when integrating completed teammate branches into the user's primary working branch.

## Target Property and Harm

- **Property**: The user's primary working branch is updated only at the end of the merge queue via fast-forward/fold, and will NEVER contain any commit from a branch that encountered merge conflicts or failed quality gates.
- **Harm**: If a rejected or conflicted branch leaks into the user branch or the user branch is partially updated mid-queue before gates run, production code breaks silently, discarded edits cause subtle regressions, and the repository is left in an inconsistent dirty state.

## Covered Files and Functions

- `src/core/merge-queue.ts`:
  - `runMergeQueue()`: sequential merge in scratch worktree, conflict abort, gate rollback via `git reset --hard prev`.
- `src/modes/team.ts`:
  - `mergeTeam()`: integration branch orchestration (`swarm/<team>/integration`), dirty tree check, and atomic fast-forward/fold into user branch.

## Tooling & Model Location

- **TLA+ Spec**: `<skills dir>/verify-formal-merge-queue/formal/MergeQueue.tla`
- **Config**: `<skills dir>/verify-formal-merge-queue/formal/MergeQueue.cfg`
- **Broken Variant (Falsification check)**: `<skills dir>/verify-formal-merge-queue/formal/MergeQueueBroken.tla`
- **Checker**: TLC2 (TLA+ Model Checker, OpenJDK 25+, `tla2tools.jar`)
- **Last Synced Commit**: `3227525`

## Bounds & Assumptions

- Modeled with up to 3 distinct tasks (`T1`, `T2`, `T3`) in the queue.
- Merge policies: `stop` (queue stops upon first conflict/gate-fail) and `skip` (queue skips the failed branch and continues).
- Single atomic merge attempt per task.
- Tasks in the queue are unique/injective.

## How to Run Verification

### 1. Verify Property (TLC Model Check)
```bash
cd .pi/skills/verify-formal-merge-queue/formal
java -cp /data/data/com.termux/files/home/tla/tla2tools.jar tlc2.TLC MergeQueue.tla
```
**Expected Output**:
`Model checking completed. No error has been found.` (0 errors).

### 2. Verify Falsification (Show It Can Fail)
Run the broken specification that simulates omitting gate failure rollback (`git reset --hard`):
```bash
cd .pi/skills/verify-formal-merge-queue/formal
java -cp /data/data/com.termux/files/home/tla/tla2tools.jar tlc2.TLC MergeQueueBroken.tla
```
**Expected Output**:
`Error: Invariant CleanIntegrationBranch is violated.`

## Distinguishing Real Bugs from Model Drift

- **Model Drift**: If `runMergeQueue` introduces additional intermediate statuses or alters the `MergeStatus` enum without updating the TLA+ actions.
- **Real Bug**: If TLC reports an invariant violation (`SafeUserBranch`, `AtomicUserBranchUpdate`, or `CleanIntegrationBranch`), it indicates a race, missing rollback, or path where unverified commits are propagated to the user's branch.
