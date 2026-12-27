----------------------------- MODULE MergeQueueBroken -----------------------------
EXTENDS Integers, Sequences, FiniteSets, TLC

(*
 * Broken variant: simulates what happens if git reset --hard is skipped
 * on gate failure (a buggy implementation that leaves failed commits in the tree).
 *)

CONSTANTS
  Tasks,
  MergePolicies

VARIABLES
  queue,
  idx,
  policy,
  integrationBranch,
  userBranch,
  outcomes,
  queueStopped,
  userBranchUpdated

vars == <<queue, idx, policy, integrationBranch, userBranch, outcomes, queueStopped, userBranchUpdated>>

Injective(s) ==
  \A i, j \in 1..Len(s) : (s[i] = s[j]) => (i = j)

InjectiveSeqs(S, maxLen) ==
  { s \in UNION { [1..n -> S] : n \in 1..maxLen } : Injective(s) }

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

SkipRemaining ==
  /\ idx <= Len(queue)
  /\ queueStopped = TRUE
  /\ outcomes' = [outcomes EXCEPT ![queue[idx]] = "skipped"]
  /\ idx' = idx + 1
  /\ UNCHANGED <<queue, policy, integrationBranch, userBranch, queueStopped, userBranchUpdated>>

MergeConflict ==
  /\ idx <= Len(queue)
  /\ queueStopped = FALSE
  /\ outcomes' = [outcomes EXCEPT ![queue[idx]] = "conflict"]
  /\ queueStopped' = IF policy = "stop" THEN TRUE ELSE queueStopped
  /\ idx' = idx + 1
  /\ UNCHANGED <<queue, policy, integrationBranch, userBranch, userBranchUpdated>>

(* BUGGY: Fails gates, sets outcome to rejected(gate), BUT forgets to rollback integrationBranch! *)
MergeSuccessGateFail ==
  /\ idx <= Len(queue)
  /\ queueStopped = FALSE
  /\ integrationBranch' = Append(integrationBranch, queue[idx])
  /\ outcomes' = [outcomes EXCEPT ![queue[idx]] = "rejected(gate)"]
  /\ queueStopped' = IF policy = "stop" THEN TRUE ELSE queueStopped
  /\ idx' = idx + 1
  /\ UNCHANGED <<queue, policy, userBranch, userBranchUpdated>>

MergeSuccessGatePass ==
  /\ idx <= Len(queue)
  /\ queueStopped = FALSE
  /\ integrationBranch' = Append(integrationBranch, queue[idx])
  /\ outcomes' = [outcomes EXCEPT ![queue[idx]] = "merged"]
  /\ idx' = idx + 1
  /\ UNCHANGED <<queue, policy, userBranch, queueStopped, userBranchUpdated>>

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

SafeUserBranch ==
  \A i \in 1..Len(userBranch) :
    outcomes[userBranch[i]] = "merged"

AtomicUserBranchUpdate ==
  userBranchUpdated => (idx > Len(queue))

CleanIntegrationBranch ==
  \A i \in 1..Len(integrationBranch) :
    outcomes[integrationBranch[i]] = "merged"

=============================================================================
