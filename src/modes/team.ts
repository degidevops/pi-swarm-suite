import * as fs from "node:fs";
import * as path from "node:path";
import { Type, type Static } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { CHILD_TOOL_NAMES, type Runtime } from "../runtime.ts";
import { addUsage, type Usage, type WorkerResult } from "../types.ts";
import { TaskStore, type TaskRecord, taskClaimableBy } from "../core/tasks.ts";
import { makeWakeCoalescer, buildInspectionPacket } from "../core/supervision.ts";
import { clearAllPresence } from "../core/presence.ts";
import { Mailbox, type MailMessage, MESSAGE_KINDS, formatMessages, isMessageKind } from "../core/mailbox.ts";
import { type Teammate, TEAM_PROTOCOL, renderOrgChart, resolveRecipient, validateOrg } from "../core/org.ts";
import { formatGateFailure, runGates } from "../core/gates.ts";
import { appendLog } from "../core/eventlog.ts";
import { buildReviewPrompt, parseVerdict } from "../core/review.ts";
import { diffSnapshots, outsideScope, scopesOverlap } from "../core/scope.ts";
import { branchExists, changedPaths, changedPathsSince, commitsSince, commitAll, createWorktree, deleteBranch, diffTextSince, dirtyPaths, ensureExcluded, git, identityArgs, mergeBranchesInto, removeWorktree, repoRoot, safeDeleteBranch, createHomeWorktree, startTaskBranch, releaseTaskBranch, headSha } from "../core/git.ts";

/** Paths changed since the task base, minus swarm's own state (never "work" — see invariant 7). */
const taskPathsSince = (cwd: string, base: string) => changedPathsSince(cwd, base).then((ps) => ps.filter((p) => !p.startsWith(".pi/swarm/")));
// isClean is intentionally not imported anymore: mergeTeam ignores swarm-owned dirt via dirtyPaths (DF-07).
import { formatOutcomes, runMergeQueue, type QueueOutcome } from "../core/merge-queue.ts";
import { appendTranscript, readTranscript, transcriptDir } from "../core/transcript.ts";
import { assertSafeName, backoffSecFor, formatTokens, formatUsd, isRateLimitError, sleep, truncate } from "../core/util.ts";
import { readTeamRunning, writeTeamRunning, removeTeamRunning } from "../core/attach.ts";
import { prepareTeamArgs } from "../core/args.ts";
import { renderCallFor, renderResultText } from "../ui.ts";

export const TeamParams = Type.Object({
  action: Type.Union(
    [
      Type.Literal("create"),
      Type.Literal("add_task"),
      Type.Literal("run"),
      Type.Literal("status"),
      Type.Literal("message"),
      Type.Literal("inbox"),
      Type.Literal("approve"),
      Type.Literal("revise"),
      Type.Literal("stop"),
      Type.Literal("team_task_add"),
      Type.Literal("reassign"),
      Type.Literal("abort_worker"),
    ],
    {
      description:
        "create: team + tasks. add_task. run: execute until tasks settle (background:true returns at once and notifies on completion). status. message: DM a teammate/'all' (delivered live if they are working). inbox: read messages teammates sent to you. approve/revise: answer a task's plan (taskId, text). stop. team_task_add: request a new task (teammate-initiated; starts pending with needsPlan). reassign: park a task pending for a different (scope-matching) mate. abort_worker: stop one running worker; its task parks as pending with no auto-retry.",
    },
  ),
  name: Type.String({ description: "Team name (letters, digits, - or _)" }),
  teammates: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String(),
        agent: Type.Optional(Type.String({ description: "Role name defined with swarm_agent. Give this OR systemPrompt." })),
        systemPrompt: Type.Optional(Type.String({ description: "Inline role instead of a swarm_agent file: this teammate's system prompt (scope, limits, what the final reply must contain). Use it when swarm_agent define is failing." })),
        tools: Type.Optional(Type.Array(Type.String(), { description: "Tool allowlist for an inline role (read, grep, find, ls; add edit, write for writers)." })),
        model: Type.Optional(Type.String()),
        title: Type.Optional(Type.String({ description: 'Job title, e.g. "Backend lead"' })),
        role: Type.Optional(Type.String({ description: "What they are responsible for (1-2 sentences). Everyone sees it in the org chart." })),
        reportsTo: Type.Optional(Type.String({ description: 'Escalation path: another teammate name, or "lead" (default)' })),
        owns: Type.Optional(Type.Array(Type.String(), { description: 'File globs they own, e.g. "crates/feed/**"; others ask them before touching it' })),
      }),
      { minItems: 1, maxItems: 16 },
    ),
  ),
  tasks: Type.Optional(
    Type.Array(
      Type.Object({
        subject: Type.String(),
        description: Type.String({ description: "Complete instructions incl. acceptance criteria" }),
        deps: Type.Optional(Type.Array(Type.String(), { description: 'Ids of earlier tasks ("1", "2", …) that must complete first' })),
        files: Type.Optional(Type.Array(Type.String(), { description: 'File-ownership globs, e.g. "crates/feed/**". Edits outside fail the attempt.' })),
        plan: Type.Optional(Type.Boolean({ description: "Require an approved plan before any code is written" })),
      }),
      { maxItems: 64 },
    ),
  ),
  to: Type.Optional(Type.String({ description: "message: teammate name or 'all'" })),
  text: Type.Optional(Type.String({ description: "message / approve / revise text" })),
  kind: Type.Optional(Type.String({ description: `message: ${MESSAGE_KINDS.join(" | ")} (default info). Use question when you need an answer, decision for rulings.` })),
  taskId: Type.Optional(Type.String({ description: "approve/revise/reassign/abort_worker: task id" })),
  background: Type.Optional(Type.Boolean({ description: "run: do not block; you are notified when the run settles" })),
  subject: Type.Optional(Type.String({ description: "team_task_add: short task title" })),
  description: Type.Optional(Type.String({ description: "team_task_add: complete instructions incl. acceptance criteria" })),
  deps: Type.Optional(Type.Array(Type.String(), { description: 'team_task_add: ids of earlier tasks ("1", "2", …) that must complete first' })),
  files: Type.Optional(Type.Array(Type.String(), { description: 'team_task_add: file-ownership globs, e.g. "crates/feed/**"' })),
  plan: Type.Optional(Type.Boolean({ description: "team_task_add: require an approved plan before any code is written" })),
});
type Params = Static<typeof TeamParams>;

interface TeamFile {
  name: string;
  createdAt: string;
  teammates: Teammate[];
}

export const teamDir = (cwd: string, name: string): string => path.join(cwd, ".pi", "swarm", "teams", assertSafeName(name, "team name"));
export const teamLog = (cwd: string, name: string): string => path.join(teamDir(cwd, name), "log.jsonl");

function loadTeam(cwd: string, name: string): TeamFile {
  const f = path.join(teamDir(cwd, name), "team.json");
  if (!fs.existsSync(f)) throw new Error(`Unknown team "${name}". Use action=create first.`);
  return JSON.parse(fs.readFileSync(f, "utf-8")) as TeamFile;
}

export function buildTaskPrompt(i: {
  team: string;
  mate: string;
  task: TaskRecord;
  deps: TaskRecord[];
  messages: MailMessage[];
  feedback?: string;
  /** Org chart with live activity (renderOrgChart). */
  org?: string;
  /** This teammate is a resident process that already worked on earlier tasks in this run. */
  continuing?: boolean;
}): string {
  const parts: string[] = [
    `You are "${i.mate}" on team "${i.team}". Complete ONLY the task below; other teammates handle other tasks in their own worktrees. Coordinate with team_ask / team_message / team_directory / team_decide.`,
    ...(i.continuing
      ? ["You are the SAME teammate continuing in this session: you remember your earlier tasks and decisions. Your workspace was switched to a fresh branch for this task, so files may differ from what you remember — re-read before editing."]
      : []),
    ...(i.org ? [`## Your team\n${i.org}\n\n${TEAM_PROTOCOL}`] : []),
    `## Task ${i.task.id}: ${i.task.subject}\n${i.task.description}`,
  ];
  if (i.task.scope?.length) parts.push(`## File ownership\nYou may only modify files matching: ${i.task.scope.join(", ")}. Changes elsewhere will be rejected.`);
  if (i.task.plan && i.task.planApproved) {
    parts.push(`## Approved plan (follow it)\n${truncate(i.task.plan, 6000)}${i.task.planFeedback ? `\n\nLead's notes: ${i.task.planFeedback}` : ""}`);
  }
  const done = i.deps.filter((d) => d.status === "completed");
  if (done.length) {
    parts.push(
      `## Results from tasks you depend on (their code is already merged into your worktree)\n` +
        done.map((d) => `### Task ${d.id}: ${d.subject}\n${truncate(d.result ?? "", 3000)}`).join("\n\n"),
    );
  }
  if (i.messages.length) parts.push(`## Messages for you\n${formatMessages(i.messages)}`);
  if (i.feedback) parts.push(`## Your previous attempt did not pass — fix this first\n${truncate(i.feedback, 4000)}`);
  parts.push(`## When finished\nReply with a concise summary: what changed, files touched, and anything the lead must know. Do not merge branches or modify other worktrees.`);
  return parts.join("\n\n");
}

export function buildPlanPrompt(i: { team: string; mate: string; task: TaskRecord }): string {
  return [
    `You are "${i.mate}" on team "${i.team}". PLANNING PASS: do not modify anything. Read the code you need, then propose a plan for the task below.`,
    `## Task ${i.task.id}: ${i.task.subject}\n${i.task.description}`,
    i.task.planFeedback ? `## The lead rejected your previous plan: ${i.task.planFeedback}\nRevise accordingly.` : "",
    `## Output\nA concise numbered plan: files to touch, approach, risks, tests. No code changes.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function statusText(cwd: string, name: string): string {
  const store = new TaskStore(path.join(teamDir(cwd, name), "tasks"));
  const s = store.summary();
  const lines = store.list().map(
    (t) =>
      `${t.id}. [${t.status}]${t.owner ? ` (${t.owner})` : ""} ${t.subject}${t.deps.length ? `  deps:${t.deps.join(",")}` : ""}${t.scope ? `  scope:${t.scope.join(",")}` : ""}${t.branch ? `  branch:${t.branch}` : ""}`,
  );
  const awaiting = store.list().filter((t) => t.status === "awaiting_approval");
  const plans = awaiting.map((t) => `\n— Plan for task ${t.id} awaiting your decision (approve/revise):\n${truncate(t.plan ?? "", 1500)}`).join("");
  return `Team ${name}: ${s.completed} done · ${s.in_progress} running · ${s.pending} pending · ${s.awaiting_approval} awaiting approval · ${s.failed} failed · ${s.blocked} blocked\n${lines.join("\n")}${plans}`;
}

function overlapWarnings(store: TaskStore): string[] {
  const all = store.list();
  const ancestors = (t: TaskRecord, seen = new Set<string>()): Set<string> => {
    for (const d of t.deps) {
      if (!seen.has(d)) {
        seen.add(d);
        const dt = all.find((x) => x.id === d);
        if (dt) ancestors(dt, seen);
      }
    }
    return seen;
  };
  const out: string[] = [];
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const a = all[i] as TaskRecord;
      const b = all[j] as TaskRecord;
      if (!scopesOverlap(a.scope, b.scope)) continue;
      if (ancestors(b).has(a.id) || ancestors(a).has(b.id)) continue; // ordered by deps: fine
      out.push(`⚠ tasks ${a.id} and ${b.id} have overlapping file scopes and no dependency between them (merge conflicts likely)`);
    }
  }
  return out;
}

async function runTeam(rt: Runtime, team: TeamFile, signal: AbortSignal | undefined, tick: (msg: string) => void): Promise<string> {
  const dir = teamDir(rt.cwd, team.name);
  const log = teamLog(rt.cwd, team.name);
  const store = new TaskStore(path.join(dir, "tasks"));
  const mailbox = new Mailbox(path.join(dir, "inbox"));
  const cfg = rt.config;

  const root = cfg.worktrees ? await repoRoot(rt.cwd) : undefined;
  if (cfg.worktrees && !root) throw new Error("worktrees are enabled but this directory is not a git repository. Run `git init` or set worktrees:false in swarm.json.");
  // Invariant 7: swarm state under .pi/swarm/ is always excluded from git status — also with
  // worktrees:false (no worktree is created, so ensureExcluded would otherwise never run and the
  // team's own log/presence files would show up as untracked dirt in the user's checkout).
  const anyRoot = root ?? (await repoRoot(rt.cwd));
  if (anyRoot) await ensureExcluded(anyRoot);
  if (!root && store.list().some((t) => t.scope?.length)) {
    throw new Error("tasks with `files` scopes require worktrees:true — without a per-task worktree the scope cannot be enforced. Enable worktrees in swarm.json or remove the files globs.");
  }
  // DF-07: swarm's own state and freshly written role files are not "dirt" for our purposes.
  if (root && (await dirtyPaths(root, [".pi/swarm/", ".pi/agents/"])).dirty.length)
    tick("warning: working tree has uncommitted changes (outside .pi/); worktrees start from the last commit and will not include them.");
  // RT-09/RT-10: remember the user's checkout so we can detect a worker touching it from a
  // worktree (worktrees isolate git state, NOT the filesystem — a bash worker can still
  // write/commit through absolute paths into the user's repository).
  const userState0 = root ? { head: await headSha(root), dirty: (await dirtyPaths(root, [".pi/swarm/", ".pi/agents/"])).dirty } : undefined;

  const resumed = store.resetStale();
  // F-5: teammates above maxConcurrency now QUEUE on the global scheduler instead of being silently dropped.
  const mates = team.teammates;
  if (mates.length > cfg.maxConcurrency) {
    tick(`warning: ${mates.length} teammates but maxConcurrency=${cfg.maxConcurrency} — the extra teammates queue and take turns instead of running in parallel.`);
  }
  for (const m of mates) rt.agentFor(m, `inline:${m.name}`); // validate before spawning anything
  // RT-L1: reviewPolicy "strict" (the default) must never silently skip review. With no
  // `reviewer` configured, fall back to a built-in READ-ONLY inline reviewer — loudly.
  const reviewer = cfg.reviewer ? rt.resolveAgent(cfg.reviewer) : cfg.reviewPolicy === "advisory" ? undefined : rt.defaultReviewer();
  if (reviewer && !cfg.reviewer) {
    appendLog(log, "review_default", { note: "reviewPolicy=strict but no `reviewer` in swarm.json — using the built-in read-only inline reviewer; set `reviewer` to a project role to customise" });
    tick("note: reviewPolicy=strict with no configured reviewer — using the built-in read-only reviewer (set `reviewer` in .pi/swarm.json to use your own role).");
  }
  appendLog(log, "run_start", { mates: mates.map((m) => m.name), resumed });
  // F-5: refuse to double-run the same team from two live pi sessions (the old running.json
  // of a dead session is stale and ignored — presence.ts uses the same PID liveness check).
  const prior = readTeamRunning(rt.cwd, team.name);
  if (prior && prior.pid !== process.pid) {
    try {
      process.kill(prior.pid, 0);
      throw new Error(`team "${team.name}" is already running in another pi session (pid ${prior.pid}). Stop it there, run /swarm attach, or wait for it to settle.`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH" && (e as Error).message?.includes("already running")) throw e;
    }
  }
  writeTeamRunning(rt.cwd, team.name, {
    team: team.name,
    startedAt: Date.now(),
    mates: mates.map((m) => m.name),
    pid: process.pid,
  });

  const stopped = () => signal?.aborted || rt.ledger.exceeded();
  const active = new Map<string, string>(); // mate -> live worker label (steerable)
  const residentKey = (mate: string) => `${team.name}/${mate}`;
  const homes = new Map<string, string>(); // mate -> stable working directory of their resident process
  const homeFor = async (mate: string): Promise<string> => {
    if (!root) return rt.cwd;
    let h = homes.get(mate);
    if (!h) {
      h = (await createHomeWorktree(root, `${team.name}-${mate}-home`)).path;
      homes.set(mate, h);
    }
    return h;
  };
  const waking = new Set<string>(); // mates currently answering mail in an idle turn
  const WAKE_KINDS = new Set(["question", "blocker", "review_request"]);
  // An idle resident teammate that receives a question/blocker is woken for ONE short turn to answer it.
  // N-3: wake control — a cap of mail-wake turns per mate per run plus a cooldown between
  // wakes stops A↔B ping-pong from burning the budget while nobody looks. The cap uses 0 to
  // disable waking entirely; when a mate hits the cap the lead is alerted once so a human
  // (or the lead itself) can answer instead of another automated wake.
  const wakeCfg = { maxPerMate: cfg.wake?.maxPerMate ?? 6, cooldownSec: cfg.wake?.cooldownSec ?? 30 };
  const wakeState = new Map<string, { count: number; lastAt: number; capped: boolean }>();
  const wake = (mate: TeamFile["teammates"][number]): void => {
    const key = residentKey(mate.name);
    if (waking.has(mate.name) || active.has(mate.name) || !rt.hasResident(key)) return;
    if (!mailbox.peek(mate.name).some((m) => WAKE_KINDS.has(m.kind ?? "info"))) return;
    const st = wakeState.get(mate.name) ?? { count: 0, lastAt: 0, capped: false };
    if (wakeCfg.maxPerMate > 0 && st.count >= wakeCfg.maxPerMate) {
      if (!st.capped) {
        st.capped = true;
        wakeState.set(mate.name, st);
        appendLog(log, "wake_suppressed", { mate: mate.name, reason: `cap ${wakeCfg.maxPerMate} reached`, pending: mailbox.peek(mate.name).length });
        rt.alert("message", team.name, `${mate.name} hit the wake cap (${wakeCfg.maxPerMate} mail-wake turns this run) and still has ${mailbox.peek(mate.name).length} unread message(s). Answer the question yourself (swarm_team action=inbox) or raise wake.maxPerMate.`);
      }
      return;
    }
    if (wakeCfg.cooldownSec > 0 && Date.now() - st.lastAt < wakeCfg.cooldownSec * 1000) return; // retry next tick
    const msgs = mailbox.drain(mate.name);
    st.count += 1;
    st.lastAt = Date.now();
    wakeState.set(mate.name, st);
    waking.add(mate.name);
    void (async () => {
      try {
        const cwd = await homeFor(mate.name);
        const preWake = root ? await changedPaths(cwd) : [];
        const wres = await rt.run({
          label: `${team.name}/${mate.name}#mail`,
          resident: key,
          cwd,
          signal,
          agent: rt.agentFor(mate, `inline:${mate.name}`),
          team: { dir, mate: mate.name },
          teamName: team.name,
          // A wake turn only answers mail: force a read-only tool allowlist (team tools for answering
          // only) so the prompt's "do not edit files" is enforced by the harness, not suggested.
          tools: ["read", "grep", "find", "ls", "team_message", "team_inbox", "team_directory"],
          task: `You have new message(s) while between tasks:\n${formatMessages(msgs)}\n\nAnswer questions with team_message kind=answer replyTo=<id>; handle blockers if you can, otherwise escalate to your manager. Do NOT start new work and do not edit files. Keep it short, then stop.`,
        });
        appendLog(log, "woke", { mate: mate.name, count: msgs.length });
        // N-3 enforcement backup: a resident that was started earlier with write-capable tools is
        // NOT restricted by the wake turn's allowlist (pi fixes tools at process start). Detect any
        // files the wake turn changed and tell the lead; the next startTaskBranch reset discards them.
        if (root) {
          const dirty = diffSnapshots(preWake, await changedPaths(cwd));
          if (dirty.length) {
            appendLog(log, "wake_dirty", { mate: mate.name, files: dirty });
            rt.alert("message", team.name, `${mate.name}'s mail-wake turn modified files (${dirty.join(", ")}) despite instructions — changes will be discarded by the next task branch; review with /swarm tail ${team.name}.`);
          }
        }
      } finally {
        waking.delete(mate.name);
      }
    })();
  };

  // Deliver DMs to teammates that are mid-task by steering their running worker.
  let leadSeen = 0;
  const watcher = setInterval(() => {
    // Teammates → lead: surface unread mail to the lead's session (it is not pushed any other way).
    const unreadForLead = mailbox.peek("lead");
    if (unreadForLead.length === 0) leadSeen = 0;
    else if (unreadForLead.length > leadSeen) {
      const fresh = unreadForLead.slice(leadSeen);
      leadSeen = unreadForLead.length;
      const urgent = fresh.some((m) => m.kind === "blocker" || m.kind === "question" || m.kind === "review_request");
      rt.alert("message", team.name, `${fresh.length} new message(s) for you in team ${team.name} (read with swarm_team action=inbox):\n${formatMessages(fresh).slice(0, 1200)}`, urgent);
    }
    for (const [mate, label] of active) {
      const msgs = mailbox.drain(mate);
      if (!msgs.length) continue;
      const body = `New message(s) from your team:\n${formatMessages(msgs)}`;
      if (rt.steer(label, body)) appendLog(log, "steered", { mate, count: msgs.length });
      else for (const m of msgs) mailbox.send(m.from, mate, m.text, { kind: m.kind, replyTo: m.replyTo }); // worker just finished: redeliver with next task
    }
    for (const m of mates) wake(m);
  }, 600);

  // Supervision wakes (SPEC.md Step 2): nudge the background lead at checkpoints so it can inspect
  // workers directly instead of waiting blindly. Coalesced per kind (reuses the wake cooldown) so a
  // busy team cannot storm the lead. A foreground lead just queues these (triggerTurn fires only idle).
  const supervisionAllow = makeWakeCoalescer(Math.max(0, cfg.wake?.cooldownSec ?? 30) * 1000);
  // Lazy body: the diff is only read when a wake actually fires (not on coalesced-away events).
  const supervisionWake = async (kind: string, body: string | (() => string | Promise<string>)): Promise<void> => {
    if (!supervisionAllow(kind)) return;
    const text = typeof body === "function" ? await body() : body;
    rt.alert("supervision", team.name, text, false, true);
  };

  const executeTask = async (mate: TeamFile["teammates"][number], task: TaskRecord): Promise<void> => {
    const agent = rt.agentFor(mate, `inline:${mate.name}`);
    const teamCtx = { dir, mate: mate.name };

    // 1) Optional planning pass (read-only), then wait for the lead's approval.
    if (task.needsPlan && !task.planApproved) {
      const res = await rt.run({
        label: `${team.name}/${mate.name}#${task.id}:plan`,
        task: buildPlanPrompt({ team: team.name, mate: mate.name, task }),
        agent,
        model: mate.model,
        tools: ["read", "grep", "find", "ls"],
        signal,
        team: teamCtx,
      });
      if (res.status === "aborted") return void store.update(task.id, { status: "pending", owner: undefined });
      if (res.status !== "ok") return void store.fail(task.id, `planning failed: ${res.error ?? "unknown"}`);
      store.update(task.id, { status: "awaiting_approval", plan: res.output, owner: undefined });
      appendLog(log, "plan_ready", { task: task.id, mate: mate.name });
      await supervisionWake("plan_ready", `Team ${team.name}: task ${task.id} (${task.subject}) by ${mate.name} has a plan awaiting your approval. Review with swarm_team({ action: "status", name: "${team.name}" }), then approve or revise.`);
      return;
    }

    // 2) Implementation on a per-task branch checked out in the teammate's HOME worktree (stable cwd for the
    //    resident process; the branch, diff, scope check, gates and review behave as with a dedicated worktree).
    let wtPath: string | undefined;
    let branch: string | undefined;
    let keepBranch = false;
    let cwd = rt.cwd;
    try {
      if (root) {
        const home = await homeFor(mate.name);
        branch = `swarm/${team.name}/${task.id}`;
        // Leftover from an earlier run: delete only when fully merged, else rename aside (F-9).
        const base = (await headSha(root)) ?? "HEAD";
        await safeDeleteBranch(root, branch, base);
        await startTaskBranch(home, branch, base);
        wtPath = home;
        cwd = home;
        const depBranches = task.deps.map((d) => store.get(d)?.branch).filter((b): b is string => !!b);
        if (depBranches.length) {
          const m = await mergeBranchesInto(home, depBranches);
          if (!m.ok) return void store.fail(task.id, m.error ?? "dependency merge failed");
        }
      }
      // RT-08: the base of THIS task = worktree HEAD after branch start + dependency merges.
      // Anything committed on top of it (base..HEAD) is the worker's own doing, and all
      // scope/review checks below look at base..worktree instead of HEAD..worktree.
      const taskBase = (await headSha(cwd)) ?? "HEAD";

      let feedback: string | undefined;
      let lastError = "";
      let reviewNote: string | undefined;

      // Pre-task hooks (trusted config only).
      if (wtPath && cfg.preHooks?.length) {
        const g = await runGates(cfg.preHooks, cwd, signal);
        if (!g.ok) {
          lastError = `pre-hook failed: ${formatGateFailure(g)}`;
          feedback = lastError;
          appendTranscript(rt.cwd, team.name, { ts: Date.now(), type: "hook", taskId: task.id, mate: mate.name, error: lastError });
          store.fail(task.id, lastError);
          appendLog(log, "task_failed", { task: task.id, mate: mate.name, error: truncate(lastError, 300), why: "pre-hook" });
          return;
        }
      }
      // Session directory for this task so a second pi session can tail its output (ROADMAP #3).
      const sessionDir = path.join(dir, "sessions", task.id);
      fs.mkdirSync(sessionDir, { recursive: true });

      let taskUsage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
      const taskStartedAt = Date.now();
      for (let attempt = 1; attempt <= cfg.maxAttempts; attempt++) {
        const label = `${team.name}/${mate.name}#${task.id}`;
        const prompt = buildTaskPrompt({
          team: team.name,
          mate: mate.name,
          task,
          deps: task.deps.map((d) => store.get(d)).filter((d): d is TaskRecord => !!d),
          messages: mailbox.drain(mate.name),
          feedback,
          org: renderOrgChart(team.teammates, store.list(), mate.name),
          continuing: rt.hasResident(residentKey(mate.name)),
        });
        active.set(mate.name, label);
        let res;
        try {
          res = await rt.run({ label, task: prompt, agent, model: mate.model, cwd, signal, steerable: true, team: teamCtx, teamName: team.name, sessionDir, resident: residentKey(mate.name) });
        } finally {
          active.delete(mate.name);
        }
        taskUsage = addUsage(taskUsage, res.usage);
        if (res.status === "aborted") return void store.update(task.id, { status: "pending", owner: undefined }); // safe to resume
        // F-4: per-task budget — exceeding it fails THIS task with a clear reason instead of burning retries.
        const per = cfg.perTask;
        if (per && res.status !== "ok") {
          const over: string[] = [];
          if (per.usd !== undefined && taskUsage.cost >= per.usd) over.push(`${formatUsd(taskUsage.cost)} of ${formatUsd(per.usd)}`);
          if (per.tokens !== undefined && taskUsage.input + taskUsage.output >= per.tokens) over.push(`${formatTokens(taskUsage.input + taskUsage.output)} of ${formatTokens(per.tokens)} tokens`);
          if (per.turns !== undefined && taskUsage.turns >= per.turns) over.push(`${taskUsage.turns} of ${per.turns} turns`);
          if (per.wallSec !== undefined && Date.now() - taskStartedAt >= per.wallSec * 1000) over.push(`over ${per.wallSec}s wall time`);
          if (over.length) {
            lastError = `per-task budget exhausted: ${over.join(", ")}`;
            feedback = lastError;
            appendLog(log, "attempt_failed", { task: task.id, attempt, why: "budget", detail: over.join(", ") });
            return void store.fail(task.id, lastError);
          }
        }
        if (res.status !== "ok") {
          lastError = res.error ?? "worker failed";
          feedback = `The worker run failed: ${lastError}`;
          appendTranscript(rt.cwd, team.name, {
            ts: Date.now(), type: "attempt", taskId: task.id, mate: mate.name, attempt, error: lastError,
          });
          appendLog(log, "attempt_failed", { task: task.id, attempt, why: "worker", error: lastError });
          // H-3: a rate-limit death is retried after an exponential cooldown, not immediately —
          // an instant retry just hits the same provider window again.
          if (isRateLimitError(lastError) && attempt < cfg.maxAttempts) {
            const waitSec = backoffSecFor(attempt);
            appendLog(log, "attempt_failed", { task: task.id, attempt, why: "rate-limit-backoff", backoffSec: waitSec });
            await sleep(waitSec * 1000, signal);
          }
          continue;
        }
        appendTranscript(rt.cwd, team.name, {
          ts: Date.now(), type: "attempt", taskId: task.id, mate: mate.name, attempt, output: truncate(res.output, 2000),
        });
        // RT-08: reject a worker that committed its own work — committed changes would
        // otherwise be invisible to HEAD-relative checks and parked on an orphan branch.
        if (wtPath) {
          const selfCommits = await commitsSince(cwd, taskBase);
          if (selfCommits.length) {
            lastError = `You committed your own work (${selfCommits.length} commit(s) on top of the task base). Never commit inside a task: the lead commits task work itself. Undo with \`git reset --soft ${taskBase.slice(0, 12)}\` and leave the changes uncommitted.`;
            feedback = lastError;
            appendTranscript(rt.cwd, team.name, { ts: Date.now(), type: "attempt", taskId: task.id, mate: mate.name, attempt, error: lastError });
            appendLog(log, "attempt_failed", { task: task.id, attempt, why: "self-commit", commits: selfCommits.length });
            continue;
          }
        }
        // RT-09/RT-10: verify the user's checkout is untouched (worktree ≠ filesystem sandbox).
        if (root && userState0) {
          const headNow = await headSha(root);
          const newDirty = (await dirtyPaths(root, [".pi/swarm/", ".pi/agents/"])).dirty.filter((p) => !userState0.dirty.includes(p));
          if (headNow !== userState0.head || newDirty.length) {
            const why = [headNow !== userState0.head ? "HEAD moved" : "", newDirty.length ? `new dirty files: ${newDirty.join(", ")}` : ""].filter(Boolean).join("; ");
            lastError = `The user's checkout changed during your task (${why}). Workers must stay inside their own worktree — absolute paths into the user's repository bypass worktree isolation.`;
            feedback = lastError;
            appendTranscript(rt.cwd, team.name, { ts: Date.now(), type: "attempt", taskId: task.id, mate: mate.name, attempt, error: lastError });
            appendLog(log, "attempt_failed", { task: task.id, attempt, why: "user-checkout", headMoved: headNow !== userState0.head, files: newDirty });
            rt.alert("message", team.name, `⚠ task ${task.id}: the user's checkout was modified from inside a worker worktree (${why}). Worktrees isolate git state only — stay inside your worktree.`);
            continue;
          }
        }
        // file-ownership enforcement (RT-07/RT-08: base-relative, renames report both paths)
        if (task.scope?.length && wtPath) {
          const bad = outsideScope(await taskPathsSince(wtPath, taskBase), task.scope, cfg.scopeAllow);
          if (bad.length) {
            lastError = `You modified files outside your allowed scope (${task.scope.join(", ")}): ${bad.join(", ")}. Revert those changes and keep to your scope.`;
            feedback = lastError;
            appendTranscript(rt.cwd, team.name, {
              ts: Date.now(), type: "attempt", taskId: task.id, mate: mate.name, attempt, error: lastError,
            });
            appendLog(log, "attempt_failed", { task: task.id, attempt, why: "scope", files: bad });
            continue;
          }
        }
        if (cfg.gates.length) {
          const g = await runGates(cfg.gates, cwd, signal);
          if (!g.ok) {
            lastError = formatGateFailure(g);
            feedback = lastError;
            appendTranscript(rt.cwd, team.name, {
              ts: Date.now(), type: "attempt", taskId: task.id, mate: mate.name, attempt, error: lastError,
            });
            appendLog(log, "attempt_failed", { task: task.id, attempt, why: "gate", command: g.results.at(-1)?.command });
            continue;
          }
        }
        // Independent review of the actual diff. Fail-closed under reviewPolicy "strict" (default):
        // no verdict, or a reviewer that cannot run after one retry, rejects the attempt. The reviewer
        // is forced read-only regardless of what its agent file allows.
        // diffText stages everything first (worktrees): take the pre-review snapshot AFTER that, so the
        // snapshot and the post-review one see the same index state and are comparable.
        const diff = await diffTextSince(cwd, taskBase, !!wtPath);
        const preReview = await taskPathsSince(cwd, taskBase);
        if (reviewer) {
          const reviewTools = cfg.reviewerBash ? ["read", "grep", "find", "ls", "bash"] : ["read", "grep", "find", "ls"];
          const reviewPrompt = buildReviewPrompt({ team: team.name, taskId: task.id, subject: task.subject, description: task.description, diff });
          let rv: WorkerResult | undefined;
          let reviewError = "";
          for (let reviewTry = 0; reviewTry < 2 && !rv; reviewTry++) {
            const r = await rt.run({
              label: reviewTry === 0 ? `${team.name}/review#${task.id}` : `${team.name}/review#${task.id}:r2`,
              task: reviewPrompt,
              agent: reviewer,
              cwd,
              signal,
              tools: reviewTools,
            });
            if (r.status === "ok") {
              rv = r;
              break;
            }
            reviewError = r.error ?? r.status;
            if (r.status === "aborted") return void store.update(task.id, { status: "pending", owner: undefined });
          }
          const verdict = rv ? parseVerdict(rv.output) : "unknown";
          reviewNote = rv ? truncate(rv.output, 1500) : `(review unavailable: ${truncate(reviewError, 200)})`;
          // RT-L2: a silent review failure must be self-explaining in the transcript.
          const reviewErr = rv
            ? !rv.output.trim()
              ? "reviewer produced no output"
              : verdict === "unknown"
                ? "no standalone `VERDICT: PASS|FAIL` line as the very last line of the reply"
                : undefined
            : truncate(reviewError, 300);
          appendTranscript(rt.cwd, team.name, {
            ts: Date.now(), type: "review", taskId: task.id, mate: mate.name, attempt, verdict,
            output: rv ? truncate(rv.output, 2000) : undefined,
            error: reviewErr,
          });
          if (verdict === "fail") {
            lastError = `Independent review FAILED:\n${rv?.output ?? ""}`;
            feedback = lastError;
            appendLog(log, "attempt_failed", { task: task.id, attempt, why: "review" });
            continue;
          }
          if (verdict === "unknown" && cfg.reviewPolicy !== "advisory") {
            lastError = rv
              ? `Independent review gave no explicit verdict (reviewPolicy=strict) — task rejected. Reviewer output:\n${rv.output}`
              : `Independent review could not run after a retry (reviewPolicy=strict) — task rejected: ${reviewError}`;
            feedback = lastError;
            appendLog(log, "attempt_failed", { task: task.id, attempt, why: "review", error: truncate(lastError, 300) });
            continue;
          }
          if (verdict === "unknown") reviewNote = `(reviewer gave no explicit verdict) ${reviewNote}`;
          // Files changed during review invalidate the review evidence — reject regardless of policy.
          const touchedDuringReview = diffSnapshots(preReview, await taskPathsSince(cwd, taskBase));
          if (touchedDuringReview.length) {
            lastError = `Files changed during review (${touchedDuringReview.join(", ")}); the review evidence is invalid. Never modify files while or after the reviewer runs.`;
            feedback = lastError;
            appendLog(log, "attempt_failed", { task: task.id, attempt, why: "review-dirty", files: touchedDuringReview });
            continue;
          }
        }

        // Post-task hooks (trusted config only), run after review passes but before commit.
        if (wtPath && cfg.postHooks?.length) {
          const g = await runGates(cfg.postHooks, cwd, signal);
          if (!g.ok) {
            lastError = `post-hook failed: ${formatGateFailure(g)}`;
            feedback = lastError;
            appendTranscript(rt.cwd, team.name, { ts: Date.now(), type: "hook", taskId: task.id, mate: mate.name, error: lastError });
            appendLog(log, "attempt_failed", { task: task.id, attempt, why: "post-hook", error: lastError });
            continue;
          }
          // Hooks may have modified files: if they did, the reviewed state is gone — re-run the gates.
          if (cfg.gates.length && diffSnapshots(preReview, await taskPathsSince(cwd, taskBase)).length) {
            const g2 = await runGates(cfg.gates, cwd, signal);
            if (!g2.ok) {
              lastError = `post-hooks changed files and the last-mile gate failed: ${formatGateFailure(g2)}`;
              feedback = lastError;
              appendTranscript(rt.cwd, team.name, { ts: Date.now(), type: "hook", taskId: task.id, mate: mate.name, error: lastError });
              appendLog(log, "attempt_failed", { task: task.id, attempt, why: "gate", lastMile: true, command: g2.results.at(-1)?.command });
              continue;
            }
          }
        }

        // Final file-ownership check as a safety net (gates/hooks may produce files).
        if (task.scope?.length && wtPath) {
          const bad = outsideScope(await taskPathsSince(wtPath, taskBase), task.scope, cfg.scopeAllow);
          if (bad.length) {
            lastError = `You modified files outside your allowed scope (${task.scope.join(", ")}): ${bad.join(", ")}. Revert those changes and keep to your scope.`;
            feedback = lastError;
            appendLog(log, "attempt_failed", { task: task.id, attempt, why: "scope", files: bad, when: "pre-commit" });
            continue;
          }
        }

        if (wtPath && branch) keepBranch = await commitAll(wtPath, `swarm(${team.name}): task ${task.id} ${task.subject}`);
        store.update(task.id, { status: "completed", result: res.output, branch: keepBranch ? branch : undefined, review: reviewNote });
        appendTranscript(rt.cwd, team.name, {
          ts: Date.now(), type: "complete", taskId: task.id, mate: mate.name, output: truncate(res.output, 3000),
          usage: res.usage ? { input: res.usage.input, output: res.usage.output, cost: res.usage.cost, turns: res.usage.turns } : undefined,
        });
        appendLog(log, "task_completed", { task: task.id, mate: mate.name, branch: keepBranch ? branch : null, attempts: attempt });
        await supervisionWake(
          "task_completed",
          async () =>
            buildInspectionPacket(
              `Team ${team.name}: task ${task.id} (${task.subject}) by ${mate.name} completed (branch ${keepBranch ? branch : "—"}). Inspect: /swarm tail ${team.name} ${task.id}.`,
              wtPath ? await diffTextSince(wtPath, taskBase, false) : undefined,
            ),
        );
        return;
      }
      store.fail(task.id, lastError || "failed");
      appendTranscript(rt.cwd, team.name, {
        ts: Date.now(), type: "fail", taskId: task.id, mate: mate.name, error: truncate(lastError, 300),
      });
      appendLog(log, "task_failed", { task: task.id, mate: mate.name, error: truncate(lastError, 300) });
      await supervisionWake(
        "task_failed",
        async () =>
          buildInspectionPacket(
            `Team ${team.name}: task ${task.id} (${task.subject}) by ${mate.name} FAILED: ${truncate(lastError, 200)}. Inspect / re-plan: swarm_team({ action: "status", name: "${team.name}" }).`,
            wtPath ? await diffTextSince(wtPath, taskBase, false) : undefined,
          ),
      );
    } finally {
      if (root && wtPath) {
        await releaseTaskBranch(wtPath); // detach so the branch can be kept (or deleted when nothing changed)
        if (branch && !keepBranch) await safeDeleteBranch(root, branch, (await headSha(root)) ?? "HEAD");
      }
    }
  };

  try {
    await Promise.all(
      mates.map(async (mate) => {
        while (!stopped()) {
          store.settleBlocked();
          const task = store.claimNext(mate.name, (t) => taskClaimableBy(t, mate.owns));
          if (!task) {
            if (!store.hasActive()) break; // nothing claimable and nothing running: settled
            await sleep(300, signal);
            continue;
          }
          tick(`${mate.name} → task ${task.id}: ${task.subject}`);
          appendLog(log, "task_started", { task: task.id, mate: mate.name, attempt: task.attempts });
          await executeTask(mate, task);
        }
      }),
    );
  } finally {
    clearInterval(watcher);
    await rt.closeResidents(`${team.name}/`); // teammates go home; their tmux windows stay open on a shell
    clearAllPresence(dir);
    if (root) for (const h of homes.values()) await removeWorktree(root, h);
    removeTeamRunning(rt.cwd, team.name);
  }
  store.settleBlocked();
  appendLog(log, "run_end", store.summary() as unknown as Record<string, unknown>);

  const u = rt.ledger.snapshot();
  const reason = rt.ledger.exceeded() ? "\n⚠ stopped: budget exceeded" : signal?.aborted ? "\n⚠ stopped: aborted (unfinished tasks are pending; run again to resume)" : "";
  const lead = new Mailbox(path.join(dir, "inbox")).drain("lead");
  const leadMsgs = lead.length ? `\n\nMessages from teammates:\n${lead.map((m) => `- ${m.from}: ${m.text}`).join("\n")}` : "";
  const awaiting = store.summary().awaiting_approval ? "\n⚠ plan(s) awaiting your decision: use action=approve or action=revise, then run again." : "";
  const merge = store.list().some((t) => t.branch) ? `\nNext: review branches, then run \`/swarm merge ${team.name}\` to merge completed tasks (agents never merge automatically).` : "";
  return `${resumed ? `(reset ${resumed} stale task(s))\n` : ""}${statusText(rt.cwd, team.name)}${leadMsgs}\n\n— ${formatUsd(u.cost)} · ↑${formatTokens(u.input)} ↓${formatTokens(u.output)}${reason}${awaiting}${merge}`;
}

/**
 * Human-triggered via `/swarm merge <team>` (F-1): task branches are merged one by one into a
 * fresh INTEGRATION branch in a scratch worktree, gates run after every accepted merge, conflicts
 * are never auto-resolved, and the user's branch is only moved at the very end (atomic). A
 * conflict or gate failure therefore never leaves the user's branch half-merged, and no task's
 * changes are silently discarded.
 */
export async function mergeTeam(rt: Runtime, name: string): Promise<string> {
  const root = await repoRoot(rt.cwd);
  if (!root) throw new Error("not a git repository");
  const dir = teamDir(rt.cwd, name);
  const store = new TaskStore(path.join(dir, "tasks"));
  const log = teamLog(rt.cwd, name);
  // DF-07: swarm's own state (.pi/swarm/) and freshly written role files (.pi/agents/) must not
  // block the merge; any OTHER dirt still does.
  const { dirty, ignored } = await dirtyPaths(root, [".pi/swarm/", ".pi/agents/"]);
  if (dirty.length) throw new Error(`working tree is not clean (${dirty.join(", ")}); commit or stash first`);
  if (ignored.length) appendLog(log, "merge_ignored_dirt", { files: ignored });
  const entries = store
    .list()
    .filter((t) => t.status === "completed" && t.branch)
    .map((t) => ({ taskId: t.id, branch: t.branch as string }));
  if (!entries.length) return "Nothing to merge: no completed task has a branch.";

  const cfg = rt.config;
  const integration = `swarm/${name}/integration`;
  // A leftover integration branch from a crashed run may hold unmerged queue commits — rename it aside (F-9).
  if (await branchExists(root, integration)) {
    await git(root, ["branch", "-m", integration, `${integration}.orphan-${Date.now().toString(36)}`]);
  }
  const baseSha = await headSha(root);
  const wt = await createWorktree(root, `merge-${name}-${Date.now().toString(36)}`, integration);
  let update = "unchanged (nothing merged)";
  try {
    const q = await runMergeQueue({ wtPath: wt.path, entries, gates: cfg.gates, mergePolicy: cfg.mergePolicy ?? "stop" });
    const merged = q.outcomes.filter((o) => o.status === "merged");
    if (merged.length > 0) {
      const ff = await git(root, ["merge", "--ff-only", integration]);
      if (ff.code === 0) {
        update = `fast-forwarded ${baseSha?.slice(0, 7) ?? "?"} → ${(await headSha(root))?.slice(0, 7) ?? "?"}`;
      } else {
        // The user's branch moved while the queue ran; fold the integration result in with a merge commit.
        const nm = await git(root, [...(await identityArgs(root)), "merge", "--no-ff", "--no-edit", integration]);
        if (nm.code === 0) {
          update = `merged (merge commit; your branch had moved) → ${(await headSha(root))?.slice(0, 7) ?? "?"}`;
        } else {
          await git(root, ["merge", "--abort"]);
          update = `NOT updated — folding the result into your branch conflicted. The full result is preserved on '${integration}'; resolve manually, then merge it.`;
        }
      }
    }
    appendLog(log, "merge", { results: q.outcomes.map((o) => `${o.branch}:${o.status}`), integration: q.integrationSha, update });
    for (const o of q.outcomes) {
      appendLog(log, "merge_outcome", { task: o.taskId, branch: o.branch, status: o.status, note: o.note });
    }
    const lines = [
      `Merge queue for team "${name}" (policy: ${cfg.mergePolicy}${cfg.gates.length ? `, gates: ${cfg.gates.length}` : ", no gates"}):`,
      ...formatOutcomes(q.outcomes),
      ``,
      `Your branch: ${update}.`,
    ];
    if (ignored.length) lines.push(`(ignored swarm-owned untracked files: ${ignored.join(", ")} — commit them if you want them tracked, e.g. .pi/agents roles)`);
    if (update.includes("NOT updated")) lines.push(`Integration branch kept: ${integration} (delete it after you are done).`);
    return lines.join("\n");
  } finally {
    await removeWorktree(root, wt.path);
    // The queue result is either in the user's branch or on the kept integration branch — the scratch
    // integration ref itself is only kept when the final update failed.
    if (!update.includes("NOT updated") && (await branchExists(root, integration))) await deleteBranch(root, integration);
  }
}

export function listTeams(cwd: string): string[] {
  const d = path.join(cwd, ".pi", "swarm", "teams");
  return fs.existsSync(d) ? fs.readdirSync(d).filter((n) => fs.existsSync(path.join(d, n, "team.json"))) : [];
}

export function teamStatus(cwd: string, name: string): string {
  loadTeam(cwd, name);
  return statusText(cwd, name);
}

export function teamTool(getRt: (cwd: string) => Runtime): ToolDefinition<typeof TeamParams, Record<string, unknown>> {
  return {
    name: "swarm_team",
    label: "Swarm: team",
    description:
      "Coordinate a team of teammates over a shared task list: dependencies, per-task git worktrees, file-ownership scopes, optional plan approval, quality gates, independent review, live teammate messaging. Each teammate\'s `agent` is a role you define first with swarm_agent (saved per project), or give the teammate an inline `systemPrompt` + `tools`; built-in names are only examples. Flow: create → run → (approve plans) → review → human runs /swarm merge. Use when tasks depend on each other or modules must be built in order.",
    promptSnippet:
      'swarm_team({ action: "create", name: "feature-x", teammates: [{ name: "impl", systemPrompt: "You implement features. Cite file:line.", tools: ["read","edit","write"] }], tasks: [{ subject: "…", description: "…", files: ["src/x/**"] }] })',
    promptGuidelines: [
      "With swarm_team, split work along module boundaries, declare deps, and give each task a `files` scope so teammates cannot collide. In a long-lived interactive session, PREFER action=run with background:true — the lead stays free and is woken when the run settles or a teammate needs it urgently, instead of being trapped in a blocking call. In a one-shot session (pi -p) your turn ending ends the process and the run is lost, so run in the foreground there. Agents never merge: tell the user to run /swarm merge <team> after review.",
      "swarm_team plan mode: approving a task plan (action=approve) does not start work — immediately call action=run again to continue the team.",
      "Supervising a background team: a wake carries an inspection packet (summary + the worker's task-branch diff). Inspect it, then climb the intervention ladder only as far as needed — 1) steer with action=message, 2) action=reassign to hand the task to a scope-matching mate, 3) action=abort_worker to stop a stuck worker (its task parks as pending, no auto-retry). Merging stays the user's call.",
    ],
    parameters: TeamParams,
    prepareArguments: prepareTeamArgs as never,
    renderCall: renderCallFor<Params>("swarm_team", (a) => `${a.action} ${a.name}${a.background ? " (background)" : ""}`),
    renderResult: renderResultText,
    async execute(_id, p: Params, signal, onUpdate, ctx) {
      const rt = getRt(ctx.cwd);
      if (typeof p.name !== "string" || !p.name.trim()) {
        throw new Error(`swarm_team ${p.action} needs "name" (the team's identifier, e.g. "feature-x") but none arrived. Invalid team name (missing). Resend the same call with "name" set.`);
      }
      const dir = teamDir(rt.cwd, p.name);
      const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} as Record<string, unknown> });

      switch (p.action) {
        case "create": {
          if (fs.existsSync(path.join(dir, "team.json"))) throw new Error(`Team "${p.name}" already exists. Use add_task or pick another name.`);
          const mates = p.teammates ?? [];
          if (!mates.length) throw new Error("create requires teammates.");
          const seen = new Set<string>();
          for (const m of mates) {
            assertSafeName(m.name, "teammate name");
            if (m.name === "lead") throw new Error('teammate name "lead" is reserved');
            if (seen.has(m.name)) throw new Error(`duplicate teammate "${m.name}"`);
            seen.add(m.name);
            rt.agentFor(m, `inline:${m.name}`);
          }
          const orgProblems = validateOrg(mates);
          if (orgProblems.length) throw new Error(`invalid team structure: ${orgProblems.join("; ")}`);
          if (!rt.config.worktrees && (p.tasks ?? []).some((t) => t.files?.length)) {
            throw new Error("tasks with `files` scopes require worktrees:true in swarm.json — without a per-task worktree the scope cannot be enforced. Enable worktrees or drop the files globs.");
          }
          fs.mkdirSync(dir, { recursive: true });
          const team: TeamFile = { name: p.name, createdAt: new Date().toISOString(), teammates: mates };
          fs.writeFileSync(path.join(dir, "team.json"), JSON.stringify(team, null, 2));
          const store = new TaskStore(path.join(dir, "tasks"));
          for (const t of p.tasks ?? []) store.create(t);
          appendLog(teamLog(rt.cwd, p.name), "created", { teammates: mates.length, tasks: p.tasks?.length ?? 0 });
          const capWarn = mates.length > rt.config.maxConcurrency
            ? `\nwarning: ${mates.length} teammates but maxConcurrency=${rt.config.maxConcurrency} — the extra teammates will queue, not run in parallel.`
            : "";
          return text(`Created team ${p.name} with ${mates.length} teammate(s).${capWarn}\n${statusText(rt.cwd, p.name)}\n${overlapWarnings(store).join("\n")}\nNext: action=run.`.trim());
        }
        case "add_task": {
          loadTeam(rt.cwd, p.name);
          if (!p.tasks?.length) throw new Error("add_task requires tasks.");
          if (!rt.config.worktrees && p.tasks.some((t) => t.files?.length)) {
            throw new Error("tasks with `files` scopes require worktrees:true in swarm.json — without a per-task worktree the scope cannot be enforced. Enable worktrees or drop the files globs.");
          }
          const store = new TaskStore(path.join(dir, "tasks"));
          for (const t of p.tasks) store.create(t);
          return text(`${statusText(rt.cwd, p.name)}\n${overlapWarnings(store).join("\n")}`.trim());
        }
        case "team_task_add": {
          loadTeam(rt.cwd, p.name);
          if (!p.subject || !p.description) throw new Error("team_task_add requires subject and description.");
          if (!rt.config.worktrees && p.files?.length) {
            throw new Error("tasks with `files` scopes require worktrees:true in swarm.json — without a per-task worktree the scope cannot be enforced. Enable worktrees or drop the files globs.");
          }
          const store = new TaskStore(path.join(dir, "tasks"));
          const t = store.create({ subject: p.subject, description: p.description, deps: p.deps, files: p.files, plan: true });
          appendLog(teamLog(rt.cwd, p.name), "task_requested", { task: t.id, subject: p.subject });
          return text(`Task ${t.id} requested: ${p.subject} — pending, awaiting the lead's plan approval.\n${statusText(rt.cwd, p.name)}`);
        }
        case "message": {
          // Fail fast with a teachable error BEFORE loadTeam: CI run 50952561477 (R-DF-02) showed the lead
          // repeating a text-less message call 4x on the bare "message requires to and text." until the
          // circuit breaker aborted the whole run.
          if (!p.to || !p.text) {
            const got = Object.keys(p).filter((k) => (p as Record<string, unknown>)[k] !== undefined);
            throw new Error(
              `message requires "to" and "text" (received: ${got.join(", ") || "nothing"}). ` +
                `Example: swarm_team({ "action": "message", "name": "<team>", "to": "<teammate|lead|all>", "text": "<message>" }). ` +
                `To answer a task plan instead, use action="approve"/"revise" with taskId and text.`,
            );
          }
          const team = loadTeam(rt.cwd, p.name);
          const box = new Mailbox(path.join(dir, "inbox"));
          if (p.kind !== undefined && !isMessageKind(p.kind)) throw new Error(`unknown kind "${p.kind}". Use: ${MESSAGE_KINDS.join(", ")}`);
          const kind = p.kind as (typeof MESSAGE_KINDS)[number] | undefined;
          if (p.to === "all") return text(`Queued for ${box.broadcast("lead", team.teammates.map((m) => m.name), p.text, { kind })} teammate(s).`);
          const to = p.to.startsWith("@") ? resolveRecipient(p.to, team.teammates, "lead") : p.to;
          if (!to || !team.teammates.some((m) => m.name === to)) throw new Error(`unknown teammate "${p.to}"`);
          box.send("lead", to, p.text, { kind });
          appendLog(teamLog(rt.cwd, p.name), "message", { to, kind });
          return text(`Queued for ${p.to}; delivered live if they are working, otherwise with their next task.`);
        }
        case "inbox": {
          loadTeam(rt.cwd, p.name);
          const msgs = new Mailbox(path.join(dir, "inbox")).drain("lead");
          return text(msgs.length ? formatMessages(msgs) : "(no messages)");
        }
        case "approve":
        case "revise": {
          const got = Object.keys(p).filter((k) => (p as Record<string, unknown>)[k] !== undefined);
          if (!p.taskId)
            throw new Error(
              `${p.action} requires taskId (the id of the task awaiting approval) (received: ${got.join(", ") || "nothing"}). ` +
                `Example: swarm_team({ "action": "${p.action}", "name": "<team>", "taskId": "1"${p.action === "revise" ? ', "text": "<what to change>"' : ""} }).`,
            );
          loadTeam(rt.cwd, p.name);
          const store = new TaskStore(path.join(dir, "tasks"));
          const t = store.get(p.taskId);
          // Split the conflated case into two teachable errors (CI run 50993354687 R-DF-02: the lead
          // approved a plan, then kept re-approving and sending malformed messages instead of calling
          // action=run again — approval alone does not start work).
          if (!t)
            throw new Error(
              `task ${p.taskId} was not found in team ${p.name}. Call swarm_team({ "action": "status", "name": "${p.name}" }) to see the task ids.`,
            );
          if (t.status !== "awaiting_approval")
            throw new Error(
              `task ${p.taskId} is not awaiting approval (status: ${t.status}) — there is nothing to ${p.action}. ` +
                `Approval is a one-time step per plan; to continue the team call: swarm_team({ "action": "run", "name": "${p.name}" }).`,
            );
          if (p.action === "revise" && !p.text)
            throw new Error(
              `revise requires text (what to change) (received: ${got.join(", ") || "nothing"}). ` +
                `Example: swarm_team({ "action": "revise", "name": "<team>", "taskId": "1", "text": "<feedback for the new plan>" }).`,
            );
          store.update(t.id, { status: "pending", planApproved: p.action === "approve", planFeedback: p.text ?? t.planFeedback });
          appendLog(teamLog(rt.cwd, p.name), p.action, { task: t.id });
          return text(
            `Task ${t.id} ${p.action === "approve" ? "approved" : "sent back for a new plan"}. ` +
              `Approval alone does not start work — continue with: swarm_team({ "action": "run", "name": "${p.name}" }).`,
          );
        }
        case "status":
          return text(`${teamStatus(rt.cwd, p.name)}${rt.runningJobs().length ? `\n\nBackground jobs: ${rt.runningJobs().map((j) => `${j.id} (${j.name})`).join(", ")}` : ""}`);
        case "stop":
          rt.abortAll("stop requested");
          return text("Aborted running workers and jobs. Unfinished tasks return to pending; run again to resume.");
        case "reassign":
        case "abort_worker": {
          loadTeam(rt.cwd, p.name);
          const store = new TaskStore(path.join(dir, "tasks"));
          const t = p.taskId ? store.get(p.taskId) : undefined;
          if (!t)
            throw new Error(
              `${p.action} needs a valid taskId (received: ${p.taskId ?? "nothing"}). Task ids in team ${p.name}: ${store.list().map((x) => x.id).join(", ") || "none"}. See swarm_team({ action: "status", name: "${p.name}" }).`,
            );
          if (t.status === "completed") throw new Error(`task ${t.id} is already completed — there is nothing to ${p.action}.`);
          const owner = t.owner;
          if (owner && t.status === "in_progress")
            rt.killWorker(`${p.name}/${owner}#${t.id}`, p.action === "reassign" ? "reassigned by lead" : "aborted by lead", "lead");
          const isRunning = t.status === "in_progress" && !!owner;
          appendLog(teamLog(rt.cwd, p.name), p.action, { task: t.id });
          if (p.action === "reassign") {
            store.update(t.id, { status: "pending", owner: undefined });
            return text(`Task ${t.id} is pending again (owner cleared) — a scope-matching mate re-claims it on the next run. Continue: swarm_team({ action: "run", name: "${p.name}" }).`);
          }
          if (!isRunning) return text(`Task ${t.id} is not running (status: ${t.status}) — nothing to abort; it is (re)claimed on the next run.`);
          return text(`Worker on task ${t.id} stopped; its task parks as pending (no auto-retry). Continue: swarm_team({ action: "run", name: "${p.name}" }).`);
        }
        case "run": {
          const team = loadTeam(rt.cwd, p.name);
          if (p.background) {
            if (rt.runningJobs().some((j) => j.name === `team:${p.name}`)) throw new Error(`team ${p.name} is already running in the background.`);
            const job = rt.startJob("team", `team:${p.name}`, (jobSignal) => runTeam(rt, team, jobSignal, () => undefined), p.name);
            return text(`Started ${job.id} in the background for team ${p.name}. You will be notified when it settles — but only while this session stays alive; in a one-shot session (pi -p) the run is lost when your turn ends, so prefer action=run WITHOUT background:true there. Meanwhile: action=status, /swarm jobs, action=message.`);
          }
          return text(await runTeam(rt, team, signal, (m) => onUpdate?.({ content: [{ type: "text", text: m }], details: {} })));
        }
      }
    },
  };
}
