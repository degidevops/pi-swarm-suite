----------------------------- MODULE MergeQueue -----------------------------
EXTENDS Integers, Sequences, FiniteSets, TLC

CONSTANTS
  Tasks,             \* Set of distinct task IDs in the queue, e.g. {"T1", "T2", "T3"}
  MergePolicies      \* {"stop", "skip"}

VARIABLES
  queue,             \* Sequence of tasks to process (injective sequence of Tasks)
  idx,               \* Current 1-based index in queue
  policy,            \* Selected merge policy: "stop" or "skip"
  integrationBranch, \* Sequence of tasks successfully merged into integration branch
  userBranch,        \* Sequence of tasks merged into the user's working branch
  outcomes,          \* Function: task -> "pending" | "merged" | "skipped" | "conflict" | "rejected(gate)"
  queueStopped,      \* Boolean: whether queue execution was stopped early
  userBranchUpdated  \* Boolean: whether user branch has received the final update

vars == <<queue, idx, policy, integrationBranch, userBranch, outcomes, queueStopped, userBranchUpdated>>

-----------------------------------------------------------------------------
(* Injective sequences (no duplicate tasks in the same queue) *)
Injective(s) ==
  \A i, j \in 1..Len(s) : (s[i] = s[j]) => (i = j)

InjectiveSeqs(S, maxLen) ==
  { s \in UNION { [1..n -> S] : n \in 1..maxLen } : Injective(s) }

(* Initial State *)
Init ==
  \E p \in MergePolicies :
  \E q \in InjectiveSeqs(Tasks, 3) :
    /\ queue = q
    /\ idx = 1
    /\ policy = p
    /\ integrationBranch = << >>
    /\ userBranch = << >>
    /\ outcomes = [t \in Tasks |-> "pending"]
    /\ queueStopped = FALSE
    /\ userBranchUpdated = FALSE

-----------------------------------------------------------------------------
(* Step 1: Queue processing loop (src/core/merge-queue.ts: lines 61-105) *)

(* Task was skipped because queue was already stopped *)
SkipRemaining ==
  /\ idx <= Len(queue)
  /\ queueStopped = TRUE
  /\ outcomes' = [outcomes EXCEPT ![queue[idx]] = "skipped"]
  /\ idx' = idx + 1
  /\ UNCHANGED <<queue, policy, integrationBranch, userBranch, queueStopped, userBranchUpdated>>

(* Attempt to merge queue[idx] - git merge conflict, aborted *)
MergeConflict ==
  /\ idx <= Len(queue)
  /\ queueStopped = FALSE
  /\ outcomes' = [outcomes EXCEPT ![queue[idx]] = "conflict"]
  /\ queueStopped' = IF policy = "stop" THEN TRUE ELSE queueStopped
  /\ idx' = idx + 1
  /\ UNCHANGED <<queue, policy, integrationBranch, userBranch, userBranchUpdated>>

(* Attempt to merge queue[idx] - git merge succeeds, but gate check fails -> hard rollback *)
MergeSuccessGateFail ==
  /\ idx <= Len(queue)
  /\ queueStopped = FALSE
  /\ outcomes' = [outcomes EXCEPT ![queue[idx]] = "rejected(gate)"]
  (* Rollback: integrationBranch is reset back to previous state *)
  /\ queueStopped' = IF policy = "stop" THEN TRUE ELSE queueStopped
  /\ idx' = idx + 1
  /\ UNCHANGED <<queue, policy, integrationBranch, userBranch, userBranchUpdated>>

(* Attempt to merge queue[idx] - git merge succeeds AND gates pass *)
MergeSuccessGatePass ==
  /\ idx <= Len(queue)
  /\ queueStopped = FALSE
  /\ integrationBranch' = Append(integrationBranch, queue[idx])
  /\ outcomes' = [outcomes EXCEPT ![queue[idx]] = "merged"]
  /\ idx' = idx + 1
  /\ UNCHANGED <<queue, policy, userBranch, queueStopped, userBranchUpdated>>

-----------------------------------------------------------------------------
(* Step 2: Final user branch update (src/modes/team.ts: lines 745-763) *)

FinalizeUserBranch ==
  /\ idx > Len(queue)
  /\ ~userBranchUpdated
  /\ userBranchUpdated' = TRUE
  /\ userBranch' = IF Len(integrationBranch) > 0 THEN integrationBranch ELSE userBranch
  /\ UNCHANGED <<queue, idx, policy, integrationBranch, outcomes, queueStopped>>

Terminated ==
  /\ idx > Len(queue)
  /\ userBranchUpdated
  /\ UNCHANGED vars

Next ==
  \/ SkipRemaining
  \/ MergeConflict
  \/ MergeSuccessGateFail
  \/ MergeSuccessGatePass
  \/ FinalizeUserBranch
  \/ Terminated

-----------------------------------------------------------------------------
(* Invariants *)

(* Invariant 1: No task rejected or conflicted is ever present in userBranch *)
SafeUserBranch ==
  \A i \in 1..Len(userBranch) :
    outcomes[userBranch[i]] = "merged"

(* Invariant 2: User branch is never updated mid-queue execution *)
AtomicUserBranchUpdate ==
  userBranchUpdated => (idx > Len(queue))

(* Invariant 3: Integration branch only contains tasks with status "merged" *)
CleanIntegrationBranch ==
  \A i \in 1..Len(integrationBranch) :
    outcomes[integrationBranch[i]] = "merged"

=============================================================================
