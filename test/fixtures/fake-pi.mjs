#!/usr/bin/env node
// A scripted stand-in for `pi` used by the e2e tests (via PI_SWARM_PI_BIN). It speaks the same
// JSON-mode and RPC-mode protocols the real pi documents, and obeys directives found in the task text:
//   FAIL:<msg>            end with a provider-style error
//   COST:<usd>            report this cost for the run
//   SLEEP:<ms>            work for a while (steerable in RPC mode)
//   WRITE:<path>=<text>   write a file in cwd
//   WRITE_BAD:<path>=<t>  write on first attempt; delete on a retry (prompt contains "did not pass")
//   CHATTER:<ms>          run a visible tool for a while, emitting tool_execution_* events (active, not silent)
//   MSG:<to>|<text>       drop a mailbox message (what the team_message tool does); to=@self -> own inbox
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const argv = process.argv.slice(2);
const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const mode = flag("--mode");
const model = flag("--model");
const tools = flag("--tools");
const sysFile = flag("--append-system-prompt");
const mate = process.env.PI_SWARM_MATE;
const teamDir = process.env.PI_SWARM_TEAM_DIR;

if (process.env.PI_FAKE_LOG) {
  fs.appendFileSync(process.env.PI_FAKE_LOG, JSON.stringify({ mode, model, tools, argv: argv.join(" "), depth: process.env.PI_SWARM_DEPTH, cwd: process.cwd(), mate, ext: flag("-e"), sys: sysFile ? fs.readFileSync(sysFile, "utf-8").slice(0, 40) : undefined, session: flag("--session"), thinking: flag("--thinking") }) + "\n");
}

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const assistant = (text, cost, error) => ({
  type: "message_end",
  message: { role: "assistant", content: [{ type: "text", text }], usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: cost } }, stopReason: error ? "error" : "stop", errorMessage: error },
});
let turnsServed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let uiWaiter = null;
async function askDialog() {
  out({ type: "extension_ui_request", id: "dlg-1", method: "confirm", title: "Allow?", message: "rm -rf?" });
  return new Promise((resolve) => { uiWaiter = resolve; setTimeout(() => resolve({ timeout: true }), 3000); });
}

async function act(task, steers, isAborted) {
  let dialog = "";
  if (mode === "rpc" && /^DIALOG:/m.test(task)) { const r = await askDialog(); dialog = r.cancelled ? " DIALOG_CANCELLED" : " DIALOG_UNANSWERED"; }
  let cost = 0.01;
  // Reviewer prompts embed the git diff, whose lines carry a +/- prefix; strip it so directives placed
  // in file CONTENT (and thus in the diff) are still executed — that is how tests make a reviewer act.
  const scan = task.includes("independent code reviewer") ? task.replace(/^[+]/gm, "") : task;
  const m = (re) => [...scan.matchAll(re)];
  const retry = task.includes("did not pass");
  const canWrite = !tools || /write|edit|bash/.test(tools); // read-only agents cannot modify files
  for (const [, c] of m(/^COST:([\d.]+)/gm)) cost = Number(c);
  for (const [, p, c] of canWrite ? m(/^WRITE:([^=\n]+)=(.*)$/gm) : []) { fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true }); fs.writeFileSync(p, c + "\n"); }
  for (const [, p, c] of canWrite ? m(/^WRITE_BAD:([^=\n]+)=(.*)$/gm) : []) { if (retry) fs.rmSync(p, { force: true }); else { fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true }); fs.writeFileSync(p, c + "\n"); } }
  // COMMIT: simulate a worker that commits its own work (RT-08 guard must reject the attempt).
  for (const [,] of canWrite ? m(/^COMMIT\b.*$/gm) : []) execFileSync("git", ["add", "-A"], { cwd: process.cwd(), stdio: "pipe" }) && execFileSync("git", ["commit", "-qm", "self"], { cwd: process.cwd(), stdio: "pipe" });
  // GITMV:a=b simulates `git mv a b` (RT-07: scope check must see BOTH paths of the rename).
  for (const [, a, b] of canWrite ? m(/^GITMV:([^=\n]+)=(.+)$/gm) : []) execFileSync("git", ["mv", a, b], { cwd: process.cwd(), stdio: "pipe" });
  // MSG: only works for team children (PI_SWARM_TEAM_DIR set) — a one-shot/review worker has no mailbox.
  for (const [, to, text] of teamDir ? m(/^MSG:([^|\n]+)\|(.*)$/gm) : []) {
    const target = to === "@self" ? mate : to;
    fs.mkdirSync(path.join(teamDir, "inbox"), { recursive: true });
    fs.appendFileSync(path.join(teamDir, "inbox", `${target}.jsonl`), JSON.stringify({ id: "x", from: mate, to: target, text, ts: new Date().toISOString() }) + "\n");
  }
  for (const [, ms] of m(/^CHATTER:(\d+)/gm)) {
    out({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "build" } });
    const end = Date.now() + Number(ms);
    while (Date.now() < end && !isAborted()) { out({ type: "tool_execution_update", toolCallId: "t1", toolName: "bash", args: {}, partialResult: { content: [{ type: "text", text: "tick" }] } }); await sleep(50); }
    out({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: { content: [] }, isError: false, durationMs: Number(ms) });
  }
  for (const [, ms] of m(/^SLEEP:(\d+)/gm)) { const end = Date.now() + Number(ms); while (Date.now() < end && !isAborted()) await sleep(40); }
  const fail = scan.match(/^FAIL:(.*)$/m);
  if (fail) return { text: "", cost, error: fail[1] };
  let text;
  if (task.includes("independent code reviewer")) {
    const diff = task.split("```diff")[1] ?? "";
    // NOVERDICT inside the diff: simulate a reviewer that forgets the verdict line (strict policy must reject).
    text = diff.includes("NOVERDICT") ? "Checked. Nothing to report." : diff.includes("FAILREVIEW") ? "Found a defect.\nVERDICT: FAIL" : "Looks fine.\nVERDICT: PASS";
  }
  else if (task.includes("PLANNING PASS")) text = "PLAN: 1. do the thing";
  else {
    text = `ok [model=${model ?? "-"} tools=${tools ?? "-"} depth=${process.env.PI_SWARM_DEPTH}] ${task.split("\n").find((l) => l.trim())?.slice(0, 60) ?? ""}`;
    if (task.includes("Approved plan (follow it)")) text += " APPROVED_PLAN";
    if (task.includes("Messages for you")) text += " HAD_INBOX";
  }
  // Reviewer prompts embed the task text/diff — keep their verdict line clean and standalone (RT-12):
  const isReview = task.includes("independent code reviewer");
  if (!isReview && task.includes("SAME teammate continuing")) text += " CONTINUING";
  if (!isReview && task.includes("WHOAMI")) text += ` WHOAMI pid=${process.pid} turn=${++turnsServed} cwd=${process.cwd()}`;
  if (!isReview) for (const s of steers) text += ` STEERED:${s}`;
  return { text: text + dialog, cost };
}

if (mode === "rpc") {
  let buf = "";
  let running = false;
  let aborted = false;
  const steers = [];
  const handle = async (cmd) => {
    if (cmd.type === "prompt") {
      out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      running = true;
      aborted = false; steers.length = 0;
      const r = await act(cmd.message, steers, () => aborted);
      running = false;
      if (!aborted) { out(assistant(r.text, r.cost, r.error)); out({ type: "agent_end", messages: [], willRetry: false }); }
      out({ type: "agent_settled", aborted });
    } else if (cmd.type === "get_state") {
      out({ id: cmd.id, type: "response", command: "get_state", success: true, data: { isStreaming: running, isCompacting: false, pendingMessageCount: 0 } });
    } else if (cmd.type === "steer") {
      steers.push(cmd.message);
      out({ id: cmd.id, type: "response", command: "steer", success: true, data: { disposition: "queued" } });
    } else if (cmd.type === "extension_ui_response") {
      uiWaiter?.(cmd);
    } else if (cmd.type === "abort") {
      aborted = true;
      out({ id: cmd.id, type: "response", command: "abort", success: true });
    }
  };
  process.stdin.on("data", (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) handle(JSON.parse(line)); }
  });
  process.stdin.on("end", () => { aborted = true; setTimeout(() => process.exit(0), running ? 100 : 0); });
} else {
  const task = argv[argv.length - 1].replace(/^Task: /, "");
  const session = flag("--session");
  if (session) fs.appendFileSync(session, JSON.stringify({ type: "message", message: { role: "user", content: task } }) + "\n", { mode: 0o600 });
  const r = await act(task, [], () => false);
  out(assistant(r.text, r.cost, r.error));
  process.exit(r.error ? 1 : 0);
}
