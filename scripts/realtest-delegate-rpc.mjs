#!/usr/bin/env node
/**
 * Real-model verification of the INTERACTIVE (RPC mode) delegate contract.
 *
 * Headless `pi -p` runs delegate calls synchronously; the async default, wait, cancel, resumeFrom and
 * `/swarm fleet` only exist in interactive sessions. This script starts a real `pi --mode rpc` lead
 * with the working-tree extension and a real model, then drives real prompts and checks the
 * artifacts on disk (never the model's claims).
 *
 * Credentials (same as scripts/realmodel.mjs):
 *   PI_TEST_API_KEY, PI_TEST_PROVIDER, PI_TEST_MODEL
 * Optional: PI_TEST_BASE_URL, PI_TEST_CONTEXT_WINDOW, PI_TEST_TIMEOUT_SECS (default 900)
 *
 *   node scripts/realtest-delegate-rpc.mjs
 *
 * Exit: 2 = credentials missing; 0 = all checks passed; 1 = a check failed or the run errored.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { EXTENSION, REPO_ROOT, makeSandbox, piBin, piVersion, writeFiles } from "./e2e/harness.mjs";

const env = process.env;
const missing = ["PI_TEST_API_KEY", "PI_TEST_PROVIDER", "PI_TEST_MODEL"].filter((k) => !env[k]?.trim());
if (missing.length) {
  console.error(`realtest-delegate-rpc: set ${missing.join(", ")}`);
  process.exit(2);
}
const KEY = env.PI_TEST_API_KEY.trim();
const PROVIDER = env.PI_TEST_PROVIDER.trim();
const MODEL = env.PI_TEST_MODEL.trim();
const BASE_URL = env.PI_TEST_BASE_URL?.trim();
const TIMEOUT_MS = Number(env.PI_TEST_TIMEOUT_SECS || 900) * 1000;
const OUT = path.resolve(env.SWARM_REPORT_DIR || path.join(REPO_ROOT, "reports"));
const EVIDENCE = path.join(OUT, "evidence", "delegate-rpc");

const secrets = [KEY, Buffer.from(KEY).toString("base64")].filter((s) => s.length >= 6);
const redact = (text) => secrets.reduce((t, s) => t.split(s).join("[REDACTED]"), String(text));

function configure(sandbox) {
  const files = {
    "settings.json": { retry: { enabled: true, maxRetries: 6, baseDelayMs: 5000 } },
    "auth.json": { [PROVIDER]: { type: "api_key", key: KEY.replace(/\$/g, "$$$$").replace(/^!/, "$!") } },
  };
  if (BASE_URL) {
    files["models.json"] = {
      providers: {
        [PROVIDER]: {
          baseUrl: BASE_URL,
          api: "openai-completions",
          apiKey: "placeholder",
          models: [{ id: MODEL, contextWindow: Number(env.PI_TEST_CONTEXT_WINDOW) || 128000, maxTokens: 8192 }],
        },
      },
    };
  }
  writeFiles(sandbox.cfgDir, files);
  fs.chmodSync(path.join(sandbox.cfgDir, "auth.json"), 0o600);
}

const flatten = (content) =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((p) => p?.text ?? "").join("") : "";

class RpcLead {
  constructor(sandbox) {
    const args = ["--mode", "rpc", "--no-session", "--offline", "--model", `${PROVIDER}/${MODEL}`, "--approve", "-e", EXTENSION];
    const childEnv = { ...process.env, PI_CODING_AGENT_DIR: sandbox.cfgDir, PI_OFFLINE: "1" };
    for (const k of ["PI_SWARM_DEPTH", "PI_SWARM_TEAM_DIR", "PI_SWARM_MATE", "PI_SWARM_CTL_DIR", "PI_SWARM_PI_BIN"]) delete childEnv[k];
    this.child = spawn(piBin(), args, { cwd: sandbox.repo, env: childEnv, stdio: ["pipe", "pipe", "pipe"], detached: true });
    this.seq = 0;
    this.pending = new Map();
    this.records = [];
    this.toolStarts = [];
    this.toolEnds = [];
    this.notifications = [];
    this.customNotifications = [];
    this.assistantTexts = [];
    this.stderr = "";
    this.buffer = "";
    this.settledWaiters = [];
    this.lastError = undefined;
    this.child.stdout.on("data", (d) => {
      this.buffer += d.toString();
      const lines = this.buffer.split("\n");
      this.buffer = lines.pop() ?? "";
      for (const line of lines) this.onLine(line);
    });
    this.child.stderr.on("data", (d) => (this.stderr = (this.stderr + d).slice(-8000)));
    this.child.on("exit", (code, signal) => {
      for (const [, p] of this.pending) p.reject(new Error(`pi rpc exited (code ${code}, signal ${signal})`));
      this.pending.clear();
    });
  }

  onLine(line) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      return;
    }
    this.records.push(rec);
    if (rec.type === "response" && rec.id && this.pending.has(rec.id)) {
      const p = this.pending.get(rec.id);
      this.pending.delete(rec.id);
      p.resolve(rec);
      return;
    }
    if (rec.type === "tool_execution_start") this.toolStarts.push({ tool: rec.toolName, args: rec.args });
    if (rec.type === "tool_execution_end") {
      this.toolEnds.push({ tool: rec.toolName, isError: !!rec.isError, text: flatten(rec.result?.content) });
    }
    if (rec.type === "extension_ui_request" && rec.method === "notify") {
      this.notifications.push({ message: rec.message, notifyType: rec.notifyType });
    }
    if (rec.type === "message_end" && rec.message?.role === "custom" && rec.message?.customType === "swarm:delegate-notification") {
      this.customNotifications.push(flatten(rec.message.content));
    }
    if (rec.type === "message_end" && rec.message?.role === "assistant") {
      const text = flatten(rec.message.content);
      if (text) this.assistantTexts.push(text);
      if (rec.message.stopReason === "error" || rec.message.errorMessage) {
        this.lastError = `${rec.message.stopReason ?? ""} ${rec.message.errorMessage ?? ""}`.trim();
      }
    }
    if (rec.type === "agent_settled") {
      const ws = this.settledWaiters;
      this.settledWaiters = [];
      for (const w of ws) w();
    }
  }

  send(command, timeoutMs = 30_000) {
    const id = `c${++this.seq}`;
    const rec = { ...command, id };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`rpc command ${command.type} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.child.stdin.write(`${JSON.stringify(rec)}\n`);
    });
  }

  async promptAndSettle(message, timeoutMs = 300_000) {
    const settled = new Promise((resolve) => this.settledWaiters.push(resolve));
    const res = await this.send({ type: "prompt", message });
    if (!res.success) throw new Error(`prompt rejected: ${res.error}`);
    const disposition = res.data?.disposition;
    if (disposition === "handled") return { disposition };
    await Promise.race([
      settled,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`prompt did not settle in ${timeoutMs}ms`)), timeoutMs)),
    ]);
    return { disposition };
  }

  mark() {
    return {
      starts: this.toolStarts.length,
      ends: this.toolEnds.length,
      notes: this.notifications.length,
      custom: this.customNotifications.length,
      texts: this.assistantTexts.length,
    };
  }

  since(mark) {
    return {
      starts: this.toolStarts.slice(mark.starts),
      ends: this.toolEnds.slice(mark.ends),
      notes: this.notifications.slice(mark.notes),
      custom: this.customNotifications.slice(mark.custom),
      texts: this.assistantTexts.slice(mark.texts),
    };
  }

  close() {
    try {
      this.child.stdin.end();
    } catch {
      /* already closed */
    }
    try {
      process.kill(-this.child.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

const checks = [];
function check(name, ok, detail = "") {
  checks.push({ name, ok: !!ok, detail });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  return !!ok;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};
const waitFor = async (fn, timeoutMs, stepMs = 500) => {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const v = fn();
    if (v) return v;
    await sleep(stepMs);
  }
  return undefined;
};
const runIdFrom = (text) => String(text ?? "").match(/del-[A-Za-z0-9-]+/)?.[0];

const sandbox = makeSandbox({
  files: {
    "package.json": {
      name: "rpc-sandbox",
      version: "1.0.0",
      type: "module",
      scripts: { test: 'node -e "console.log(\'ok\')"' },
    },
    "src/example.ts": "export const add = (a: number, b: number) => a + b;\n",
  },
});
configure(sandbox);
const lead = new RpcLead(sandbox);
const runDir = (runId) => path.join(sandbox.repo, ".pi", "swarm", "delegate", runId);
let runIds = {};

try {
  console.log(`realtest-delegate-rpc: pi ${piVersion() ?? "?"} · ${PROVIDER}/${MODEL}`);
  console.log(`  sandbox: ${sandbox.repo}`);
  const started = Date.now();

  // ── 1. async default + wait ────────────────────────────────────────────────────────────────
  console.log("\n[1] interactive swarm_delegate starts in background; wait collects the result");
  let m = lead.mark();
  await lead.promptAndSettle(
    'Use swarm_delegate to delegate a read-only review of package.json to the built-in reviewer agent (pass agent: "reviewer"; do not call swarm_agent). This is an interactive session, so the delegate starts in the background. Then call swarm_delegate_wait with the returned runId and timeoutSec 120, and report the runId and the VERDICT.',
    TIMEOUT_MS,
  );
  let s = lead.since(m);
  const delegateStart = s.starts.find((c) => c.tool === "swarm_delegate");
  const delegateEnd = s.ends.find((c) => c.tool === "swarm_delegate");
  const waitStart = s.starts.find((c) => c.tool === "swarm_delegate_wait");
  const waitEnd = s.ends.find((c) => c.tool === "swarm_delegate_wait");
  const runId1 = runIdFrom(delegateEnd?.text);
  runIds.async = runId1;
  check("swarm_delegate called", !!delegateStart);
  check("swarm_delegate returned a background runId", !!runId1 && /Started delegate run/.test(delegateEnd?.text ?? "") && /background/.test(delegateEnd?.text ?? ""), runId1 ?? (delegateEnd?.text ?? "").slice(0, 120));
  check("swarm_delegate_wait called with the runId", !!waitStart && waitStart.args?.runId === runId1, `runId=${waitStart?.args?.runId ?? "none"}`);
  const st1 = runId1 ? readJson(path.join(runDir(runId1), "status.json")) : undefined;
  const out1 = runId1 ? (() => { try { return fs.readFileSync(path.join(runDir(runId1), "out.md"), "utf8"); } catch { return ""; } })() : "";
  check("artifact status.json says ok", st1?.status === "ok", st1?.status ?? "missing");
  check("artifact out.md contains the reviewer verdict", /VERDICT:\s*(PASS|FAIL)/i.test(out1));
  const note1 = s.custom.join("\n");
  check("background notification carries the worker output", /VERDICT:\s*(PASS|FAIL)/i.test(note1), note1.slice(0, 100).replace(/\n/g, " "));
  check("wait returns the output or its dedupe notice", /VERDICT/i.test(waitEnd?.text ?? "") || /already settled \(ok\)/.test(waitEnd?.text ?? ""), (waitEnd?.text ?? "").slice(0, 80).replace(/\n/g, " "));
  check("lead reply reports the runId and verdict", !!runId1 && (s.texts.at(-1) ?? "").includes(runId1) && /VERDICT/i.test(s.texts.at(-1) ?? ""));
  fs.mkdirSync(EVIDENCE, { recursive: true });
  if (out1) fs.writeFileSync(path.join(EVIDENCE, "scenario1-out.md"), out1);
  if (st1) fs.writeFileSync(path.join(EVIDENCE, "scenario1-status.json"), JSON.stringify(st1, null, 2));

  // ── 2. cancel + resumeFrom ──────────────────────────────────────────────────────────────────
  console.log("\n[2] cancel a running delegate run, then resume it with resumeFrom");
  m = lead.mark();
  await lead.promptAndSettle(
    'Start a background swarm_delegate run with exactly one task: { task: "Run this exact bash command and wait for it to finish: sleep 90 && echo DONE. Then reply DONE.", agent: "worker", tools: ["bash"] }. Do not pass async:false and do not wait. Report the runId.',
    TIMEOUT_MS,
  );
  s = lead.since(m);
  const delegate2 = s.ends.find((c) => c.tool === "swarm_delegate");
  const runId2 = runIdFrom(delegate2?.text);
  runIds.cancelled = runId2;
  check("long-running delegate started in background", !!runId2 && /background/.test(delegate2?.text ?? ""), runId2 ?? (delegate2?.text ?? "").slice(0, 120));
  if (runId2) {
    const sessionReady = await waitFor(() => {
      try {
        return fs.readdirSync(runDir(runId2)).find((f) => f === "session.jsonl");
      } catch {
        return undefined;
      }
    }, 30_000);
    check("worker session file exists before cancel (resume needs it)", !!sessionReady, sessionReady ?? "missing");
    const stBefore = readJson(path.join(runDir(runId2), "status.json"));
    check("run is still running when we cancel", stBefore?.status === "running", stBefore?.status ?? "missing");
  }

  m = lead.mark();
  await lead.promptAndSettle(
    runId2
      ? `Call swarm_delegate_cancel with runId "${runId2}". Then call swarm_delegate with resumeFrom "${runId2}" and task "Do not run any commands. Reply with exactly RESUMED-OK." Wait for the new run with swarm_delegate_wait (timeoutSec 120) and report the new runId and the worker output.`
      : 'Explain that the previous runId was missing.',
    TIMEOUT_MS,
  );
  s = lead.since(m);
  const cancelEnd = s.ends.find((c) => c.tool === "swarm_delegate_cancel");
  const resumeStart = s.starts.filter((c) => c.tool === "swarm_delegate").at(-1);
  const resumeEnd = s.ends.filter((c) => c.tool === "swarm_delegate").at(-1);
  const waitEnd2 = s.ends.filter((c) => c.tool === "swarm_delegate_wait").at(-1);
  const runId3 = runIdFrom(resumeEnd?.text);
  runIds.resumed = runId3;
  check("swarm_delegate_cancel called", !!cancelEnd && /cancel/i.test(cancelEnd.text ?? ""), (cancelEnd?.text ?? "").slice(0, 100));
  check("swarm_delegate called with resumeFrom", !!resumeStart && String(resumeStart.args?.resumeFrom ?? "") === runId2, `resumeFrom=${resumeStart?.args?.resumeFrom ?? "none"}`);
  check("resumed run got a new runId", !!runId3 && runId3 !== runId2, runId3 ?? "missing");
  const st2 = runId2 ? readJson(path.join(runDir(runId2), "status.json")) : undefined;
  const st3 = runId3 ? readJson(path.join(runDir(runId3), "status.json")) : undefined;
  const out3 = runId3 ? (() => { try { return fs.readFileSync(path.join(runDir(runId3), "out.md"), "utf8"); } catch { return ""; } })() : "";
  check("cancelled run status is cancelled", st2?.status === "cancelled", st2?.status ?? "missing");
  check("resumed run status is ok", st3?.status === "ok", st3?.status ?? "missing");
  check("resumed out.md contains RESUMED-OK", /RESUMED-OK/.test(out3));
  check("resumeFrom recorded on the new run", st3?.request?.resumedFrom === runId2, st3?.request?.resumedFrom ?? "missing");
  const note2 = s.custom.join("\n");
  check("background notification carries the resumed output", /RESUMED-OK/.test(note2), note2.slice(0, 100).replace(/\n/g, " "));
  check("wait returns the resumed output or its dedupe notice", /RESUMED-OK/.test(waitEnd2?.text ?? "") || /already settled \(ok\)/.test(waitEnd2?.text ?? ""), (waitEnd2?.text ?? "").slice(0, 80).replace(/\n/g, " "));
  if (st2) fs.writeFileSync(path.join(EVIDENCE, "scenario2-cancelled-status.json"), JSON.stringify(st2, null, 2));
  if (st3) fs.writeFileSync(path.join(EVIDENCE, "scenario2-resumed-status.json"), JSON.stringify(st3, null, 2));
  if (out3) fs.writeFileSync(path.join(EVIDENCE, "scenario2-resumed-out.md"), out3);

  // ── 3. /swarm fleet command through the real RPC command path ───────────────────────────────
  console.log("\n[3] /swarm fleet command lists the runs from this session");
  m = lead.mark();
  const fleetRes = await lead.promptAndSettle("/swarm fleet", 60_000);
  await sleep(500);
  s = lead.since(m);
  const fleetText = s.notes.map((n) => n.message).join("\n");
  check("slash command was handled", fleetRes.disposition === "handled", fleetRes.disposition ?? "?");
  check("/swarm fleet notification lists the runs", !!runId3 && fleetText.includes(runId3) && fleetText.includes(runId2), fleetText.slice(0, 160).replace(/\n/g, " | "));
  fs.writeFileSync(path.join(EVIDENCE, "scenario3-fleet.txt"), fleetText);

  const secs = Math.round((Date.now() - started) / 1000);
  const failed = checks.filter((c) => !c.ok);
  fs.writeFileSync(
    path.join(EVIDENCE, "summary.json"),
    JSON.stringify({ provider: PROVIDER, model: MODEL, pi: piVersion(), seconds: secs, runIds, checks: checks.map((c) => ({ ...c, detail: redact(c.detail) })) }, null, 2),
  );
  fs.writeFileSync(path.join(EVIDENCE, "records.jsonl"), redact(lead.records.map((r) => JSON.stringify(r)).join("\n")));
  console.log(`\nrealtest-delegate-rpc: ${checks.length - failed.length} PASS · ${failed.length} FAIL · ${secs}s`);
  console.log(`  evidence: ${EVIDENCE}`);
  if (failed.length) {
    if (lead.lastError) console.log(`  last model error: ${redact(lead.lastError)}`);
    if (lead.stderr.trim()) console.log(`  stderr tail: ${redact(lead.stderr).slice(-600)}`);
  }
  process.exitCode = failed.length ? 1 : 0;
} catch (e) {
  console.error(`realtest-delegate-rpc: ERROR ${redact(e instanceof Error ? e.message : String(e))}`);
  if (lead.lastError) console.error(`  last model error: ${redact(lead.lastError)}`);
  if (lead.stderr.trim()) console.error(`  stderr tail: ${redact(lead.stderr).slice(-600)}`);
  fs.mkdirSync(EVIDENCE, { recursive: true });
  fs.writeFileSync(path.join(EVIDENCE, "records.jsonl"), redact(lead.records.map((r) => JSON.stringify(r)).join("\n")));
  process.exitCode = 1;
} finally {
  lead.close();
  sandbox.remove();
}
