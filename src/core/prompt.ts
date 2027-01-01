/**
 * The model-facing system-prompt section that teaches the model what the swarm tools are,
 * when to pick which mode, and — when other delegation tools (e.g. billion-context's
 * acp_delegate) are also installed — to prefer the swarm tools for delegation.
 *
 * This exists because tool descriptions and rule bullets alone lose to any competitor that
 * injects a dedicated prompt section: the section is where the model looks for guidance.
 */

export const SWARM_TOOL_NAMES = new Set(["swarm_agent", "swarm_delegate", "swarm_delegate_wait", "swarm_delegate_cancel", "swarm_team", "swarm_workflow"]);

/** Tools that belong to this extension but are only registered inside team children. */
const OWN_CHILD_TOOLS = new Set(["team_message", "team_inbox", "team_tasks", "team_task_request"]);

/** Heuristic: names of foreign tools that also offer delegation / sub-agents. */
const COMPETITOR_RE = /(delegate|subagent|sub_agent|dispatch|spawn_?agent|agent_?spawn|agent_?team|crew|swarm)/i;

/**
 * Detect other delegation/orchestration tools among the active tools, so the prompt section
 * (and /swarm doctor) can address them explicitly. Swarm tools and our child tools are excluded.
 */
export function detectCompetitorTools(selectedTools: readonly string[]): string[] {
  const found = new Set<string>();
  for (const t of selectedTools) {
    if (SWARM_TOOL_NAMES.has(t) || OWN_CHILD_TOOLS.has(t)) continue;
    if (COMPETITOR_RE.test(t)) found.add(t);
  }
  return [...found].sort();
}

/** Collapse acp_delegate_wait/acp_delegate_cancel style variants into their base tool. */
export function summarizeCompetitors(tools: readonly string[]): string[] {
  const bases = new Map<string, boolean>(); // base name -> has helper variants
  for (const t of tools) {
    const m = t.match(/^(.*)_(wait|cancel|status|result)$/);
    if (m) bases.set(m[1]!, true);
    else if (!bases.has(t)) bases.set(t, false);
  }
  return [...bases.entries()].map(([base, hasHelpers]) => (hasHelpers ? `${base} (and helpers)` : base)).sort();
}

function coexistenceParagraph(competitors: readonly string[]): string {
  if (!competitors.length) return "";
  const list = summarizeCompetitors(competitors).join(", ");
  return [
    "",
    "Tool preference:",
    `Other delegation tools are also installed in this session: ${list}.`,
    "Prefer the swarm_* tools for delegation. For a single review or investigation, call swarm_delegate directly with a built-in role (e.g. agent: \"reviewer\") — no swarm_agent setup is needed. A single swarm_delegate task already covers one-shot sub-agent use, and only the swarm tools offer parallel task batches, git worktree isolation, file-ownership scopes, plan approval, review gates, budget control and resumable runs. Use another delegation tool only when the user explicitly asks for it by name.",
  ].join("\n");
}

/** The full <swarm_orchestration> section body (without the surrounding XML tag). */
export function buildSwarmSection(competitors: readonly string[], customRolesOnly = true): string {
  const roles = customRolesOnly
    ? [
        "Roles — priority: project role (.pi/agents) > inline role/tools on the task > built-in fallback (swarm_delegate only):",
        "- Built-in agents work with no setup on swarm_delegate: pass agent: \"reviewer\" (or researcher, planner, oracle, worker) directly. No swarm_agent call is needed for a one-off review or investigation.",
        "- Define project roles with swarm_agent when a role will be reused or needs project-specific rules: name, description, tools (least privilege), and a system prompt that states scope, limits and what the final reply must contain. Saved in this project's .pi/agents/ and used as `agent` in swarm_delegate, swarm_team and swarm_workflow (project roles override built-ins of the same name).",
        '- No project role? For swarm_delegate, an inline role (role + tools on the task) layers on top of the named role, and the 5 built-in fallbacks (reviewer, researcher, planner, oracle, worker) are used when no project role has that name. swarm_team teammates and swarm_workflow stages still require a project role or an inline systemPrompt + tools.',
        "- If swarm_agent define fails twice with the same error, do not repeat it: switch to the inline form above and continue.",
        "- Tool menu: read-only = read, grep, find, ls (bash can run checks but can also write); add edit, write for roles that change code, and isolate those (worktree:true or swarm_team).",
        '- Examples to adapt (not usable as-is): reviewer, researcher, planner, oracle, worker — see swarm_agent action="examples"; `from:"reviewer"` copies one as a starting point.',
        "- Reuse: swarm_agent action=list shows this project's roles; check it before defining a duplicate.",
      ]
    : [
        "Roles: built-in agents work with no setup — reviewer (read-only review, ends with VERDICT: PASS or FAIL), researcher (read-only investigation), planner (read-only plan), oracle (read-only advice), worker (makes changes). They are defaults: shape the role to the task with swarm_agent (saved in .pi/agents/, overrides a built-in of the same name) or an inline role/tools on a swarm_delegate task.",
      ];
  return [
    "SWARM ORCHESTRATION — parallelize work with swarm_delegate / swarm_team / swarm_workflow",
    "",
    "Pick by task shape:",
    "- 1 to 3 quick, self-contained checks or isolated edits (narrow scope) → swarm_delegate. In interactive sessions it runs in the background by default (returns runId; a notification wakes you when it settles; async:false blocks); in print/json it is synchronous. Use swarm_delegate_wait({ runId }) / swarm_delegate_cancel({ runId }) on background runs. For larger or structured batches, use swarm_workflow or swarm_team instead.",
    "- Multi-file audit, batch investigation (>3 items), or any fan-out requiring an aggregated summary/report → swarm_workflow. Stage 1: fanout, Stage 2: single (reduce). Use background:true to keep the lead responsive and journaled for free resume.",
    "- Feature implementation, multi-step engineering, or interdependent modules that touch files and need testing/review before merge → swarm_team: shared task list, deps, per-task worktrees, file scopes, plan approval, gates, review. Approving a plan (action=approve) does not start work — call action=run again after approving. Use background:true in interactive sessions.",
    "- One small task → do it yourself; do not spawn workers.",
    "",
    ...roles,
    "",
    "Examples:",
    '// 1. Define role:',
    'swarm_agent({ action: "define", name: "auth-reviewer", description: "Reviews auth code", tools: ["read", "grep", "find", "ls"], prompt: "You review code for race conditions and security bugs. Never modify files. Cite file:line. End with VERDICT: PASS or VERDICT: FAIL." })',
    '// 2. Quick parallel checks (<=3 tasks):',
    'swarm_delegate({ tasks: [',
    '  { task: "Review src/auth.ts for race conditions", agent: "reviewer" }',
    '  { task: "Find callers of parseConfig()", role: "You trace call paths. Read-only. Cite file:line.", tools: ["read", "grep", "find", "ls"] },',
    "] })",
    '// 3. Multi-item fan-out and reduce report (audit, migrations, batch scans):',
    'swarm_workflow({ background: true, stages: [',
    '  { id: "audit", kind: "fanout", agent: "auth-reviewer", items: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"], template: "Audit {item} for security bugs." },',
    '  { id: "report", kind: "single", systemPrompt: "You summarize findings.", tools: ["read"], template: "Synthesize these findings into a unified report: {results}" },',
    "] })",
    "",
    "Rules:",
    "- Workers cannot see this conversation. Every task must be self-contained: full context, file paths, acceptance criteria.",
    "- Handoff contract for every delegated task: objective (what to do), boundaries (files you own / must not touch), and output format (what the final reply must contain).",
    "- Do not use swarm_delegate for batch reviews or scans across more than 3 files/items: use swarm_workflow with fanout and reduce stages instead.",
    "- Never assign overlapping files to parallel tasks. Tasks that write files need isolation: worktree:true in delegate/workflow, or swarm_team (worktrees on by default).",
    "- Agents never merge branches. After a team run, tell the user to review and run /swarm merge <team>.",
    "- In a long-lived interactive session, prefer background:true for swarm_team run — the lead stays free and is woken when the run settles or a teammate needs it urgently. In a one-shot session (pi -p) your turn ending ends the process and the run is lost — there, run in the foreground (blocking). swarm_delegate follows the same rule automatically (background in interactive, sync in print/json).",
    "- Check /swarm cost before scaling up; a budget stops runs automatically and unfinished work stays resumable.",
    "- If a swarm tool call fails, read the error — it names the keys that arrived and which are missing. Never repeat an identical failing call: after a few repeats the run is aborted automatically. Fix the arguments or switch to the inline role form.",
    "- Roles for swarm_team teammates and swarm_workflow stages: `agent: \"<role-name>\"` (a defined role) or `systemPrompt: \"<prompt>\"` + `tools: [...]` (inline). The inline prompt field on a swarm_delegate task is `role`.",
    coexistenceParagraph(competitors),
  ]
    .filter((s) => s !== undefined)
    .join("\n")
    .trim();
}
