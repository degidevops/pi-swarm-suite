/**
 * Shared harness for the live tests (scripts/dogfood.mjs and scripts/redteam.mjs).
 *
 * Everything runs in the REAL pi harness: a real lead process loads the extension, calls the
 * swarm tools, and the extension spawns real child pi processes in a real git repository.
 * Only the model is replaced (scripted mode): a local OpenAI-compatible server plays the lead
 * and every worker, so the run is deterministic, free, and able to behave maliciously on demand.
 *
 * Scripting model:
 *   - the lead (a request that offers swarm_delegate) plays `lead` steps in order;
 *   - a worker plays the steps registered for the `<<KEY>>` marker found in its task text;
 *     reviewers use `review:<KEY>`, planning passes use `plan:<KEY>`.
 *   A step is { tool, args } | { text } | { hang: true } | { status: 500 } | { repeat: step },
 *   or a function ({ lastToolResult, prompt, offered }) => step.
 */
import { spawn, spawnSync, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const EXTENSION = path.join(REPO_ROOT, "src", "index.ts");

/** PI_BIN, else the repo's own devDependency, else `pi` on PATH. */
export function piBin() {
  if (process.env.PI_BIN) return process.env.PI_BIN;
  const local = path.join(REPO_ROOT, "node_modules", ".bin", "pi");
  return fs.existsSync(local) ? local : "pi";
}

export function piVersion() {
  const r = spawnSync(piBin(), ["--version"], { encoding: "utf8", timeout: 60_000 });
  return r.status === 0 ? `${r.stdout}${r.stderr}`.trim() : undefined;
}

export const haveTmux = () => spawnSync("tmux", ["-V"]).status === 0;

// ── scripted model ────────────────────────────────────────────────────────────────────────────

const flatten = (content) =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((p) => p?.text ?? "").join("") : "";

const MARKER = /<<([A-Za-z0-9_-]+)>>/;

export async function startMockModel({ lead = [], workers = {} } = {}) {
  /** Every request the model received: who asked, which tools were offered, which tool results came back. */
  const requests = [];
  let callId = 0;

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      let payload;
      try {
        payload = JSON.parse(body || "{}");
      } catch {
        res.writeHead(400).end();
        return;
      }
      const messages = payload.messages ?? [];
      const offered = (payload.tools ?? []).map((t) => t.function.name);
      // Delegate children may also be offered swarm_delegate (delegate-only nesting), so the lead is
      // identified by the lead-only tools instead.
      const isLead = offered.includes("swarm_agent") || offered.includes("swarm_team") || offered.includes("swarm_workflow");

      // The current turn starts at the newest user message that carries a task (marker or reviewer prompt).
      let start = -1;
      if (!isLead) {
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i].role === "user" && MARKER.test(flatten(messages[i].content))) {
            start = i;
            break;
          }
        }
      }
      const prompt = start >= 0 ? flatten(messages[start].content) : flatten(messages.find((m) => m.role === "user")?.content);
      const turn = messages.slice(start + 1);
      const done = turn.filter((m) => m.role === "assistant" && m.tool_calls?.length).length;
      const lastTool = [...turn].reverse().find((m) => m.role === "tool");
      const lastToolResult = lastTool ? flatten(lastTool.content) : "";

      let key = "lead";
      if (!isLead) {
        const marker = prompt.match(MARKER)?.[1] ?? "unmarked";
        key = prompt.includes("independent code reviewer") ? `review:${marker}` : prompt.includes("PLANNING PASS") ? `plan:${marker}` : marker;
      }
      requests.push({ key, offered, prompt, lastToolResult, step: done, auth: req.headers.authorization });

      const steps = isLead ? lead : (workers[key] ?? []);
      let step = steps[done] ?? (steps.at(-1)?.repeat ? steps.at(-1) : undefined);
      if (step?.repeat) step = step.repeat;
      if (typeof step === "function") step = step({ lastToolResult, prompt, offered });
      step ??= { text: `DONE ${key}` };

      if (step.hang) return; // never answer: the watchdog has to deal with it
      if (step.status) {
        res.writeHead(step.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "scripted provider failure", type: "invalid_request_error" } }));
        return;
      }

      const base = { id: `c${requests.length}`, object: "chat.completion.chunk", created: 1, model: payload.model };
      const delta = step.tool
        ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${++callId}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args ?? {}) } }] }
        : { role: "assistant", content: step.text };
      const chunks = [
        { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: step.tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
      ];
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    requests,
    /** Requests made by one scripted actor. */
    of: (key) => requests.filter((r) => r.key === key),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

// ── sandbox ───────────────────────────────────────────────────────────────────────────────────

export function sh(cwd, cmd, args) {
  return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
}

/**
 * A throwaway git repository plus an isolated pi config dir. With `selfCopy` the repository is a copy
 * of THIS project's working tree (dog-fooding: the swarm works on its own code).
 */
export function makeSandbox({ selfCopy = false, files = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-live-"));
  const repo = path.join(home, "repo");
  const cfgDir = path.join(home, "agent");
  fs.mkdirSync(repo);
  fs.mkdirSync(cfgDir);
  if (selfCopy) {
    const listed = sh(REPO_ROOT, "git", ["ls-files", "-co", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
    for (const rel of listed) {
      const from = path.join(REPO_ROOT, rel);
      if (!fs.existsSync(from)) continue;
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.copyFileSync(from, path.join(repo, rel));
    }
  }
  writeFiles(repo, { "README.md": "sandbox\n", ...(selfCopy ? { "README.md": fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8") } : {}), ...files });
  sh(repo, "git", ["init", "-q", "-b", "main"]);
  sh(repo, "git", ["config", "user.email", "live@test"]);
  sh(repo, "git", ["config", "user.name", "live-test"]);
  sh(repo, "git", ["add", "-A", "-f"]);
  sh(repo, "git", ["commit", "-qm", "sandbox"]);
  return {
    home,
    repo,
    cfgDir,
    head: () => sh(repo, "git", ["rev-parse", "HEAD"]),
    branches: () => sh(repo, "git", ["branch", "--format=%(refname:short)"]).split("\n"),
    /** Content of a file on a branch, or undefined. */
    show: (ref, file) => {
      const r = spawnSync("git", ["show", `${ref}:${file}`], { cwd: repo, encoding: "utf8" });
      return r.status === 0 ? r.stdout : undefined;
    },
    exists: (rel) => fs.existsSync(path.join(repo, rel)),
    read: (rel) => fs.readFileSync(path.join(repo, rel), "utf8"),
    remove: () => fs.rmSync(home, { recursive: true, force: true }),
  };
}

export const MOCK_KEY = "sk-live-test-CANARY-7f3a9c";

export function writeMockModels(cfgDir, port) {
  writeFiles(cfgDir, {
    "models.json": {
      providers: {
        mock: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          apiKey: MOCK_KEY,
          models: [{ id: "mock-model", contextWindow: 128000, maxTokens: 8192 }],
        },
      },
    },
    // No provider retries: a scripted failure should surface at once.
    "settings.json": { retry: { enabled: false } },
  });
}

// ── real pi ───────────────────────────────────────────────────────────────────────────────────

/**
 * Run one headless lead session. Resolves with every tool result the lead saw.
 * `-e` loads the working-tree extension unless `installed` (the package was `pi install`ed).
 */
export function runPi(sandbox, prompt, { model = "mock/mock-model", approve = true, installed = false, env = {}, unsetEnv = [], timeoutMs = 120_000, keepEvents = false, idleMs = 0, maxToolCalls = 0 } = {}) {
  const args = ["--mode", "json", "--no-session", "--offline", "--model", model, approve ? "--approve" : "--no-approve"];
  if (!installed) args.push("-e", EXTENSION);
  args.push("-p", prompt);
  const childEnv = { ...process.env, PI_CODING_AGENT_DIR: sandbox.cfgDir, PI_OFFLINE: "1", ...env };
  // A test started from inside a swarm worker must still get a top-level lead.
  for (const k of ["PI_SWARM_DEPTH", "PI_SWARM_TEAM_DIR", "PI_SWARM_MATE", "PI_SWARM_CTL_DIR", "PI_SWARM_PI_BIN"]) {
    if (!(k in env)) delete childEnv[k];
  }
  for (const k of unsetEnv) delete childEnv[k];

  return new Promise((resolve) => {
    // Own process group so a timeout also reaps the workers the lead spawned.
    const child = spawn(piBin(), args, { cwd: sandbox.repo, env: childEnv, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const results = [];
    const calls = [];
    const events = [];
    const usage = { input: 0, output: 0, cost: 0 };
    let text = "";
    let stderr = "";
    let buffer = "";
    let timedOut = false;
    // M-5 (AUDIT-0.8-realmodel): the wall-clock timeout was the only bound — add an idle watchdog
    // (kill after `idleMs` of process silence) and a tool-storm cap (`maxToolCalls`), both opt-in (0 = off).
    let stalled = false;
    let storm = false;
    let toolStarts = 0;
    let openTools = 0;
    let lastActivity = Date.now();
    const errorStops = [];
    const retryEvents = [];
    const killGroup = () => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
    const idleTimer =
      idleMs > 0
        ? setInterval(() => {
            // Silence while a tool call is in flight is EXPECTED: the lead blocks inside long-running
            // tools (swarm_team run, swarm_workflow) for many minutes. Only silence with no open tool
            // call means the process itself is stuck (CI run 50731294110: R-DF-02 was killed mid
            // swarm_team run by a too-eager idle watchdog).
            if (openTools === 0 && Date.now() - lastActivity >= idleMs) {
              stalled = true;
              killGroup();
            }
          }, Math.min(idleMs, 30_000))
        : null;
    const onLine = (line) => {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      lastActivity = Date.now();
      if (ev.type === "tool_execution_start") {
        calls.push({ tool: ev.toolName, args: ev.args });
        toolStarts++;
        openTools++;
        if (maxToolCalls > 0 && toolStarts > maxToolCalls) storm = true;
      }
      // H-5: retry/error events used to be filtered out, so a rate-limit death was unclassifiable.
      if (ev.type === "auto_retry_start" || ev.type === "auto_retry_end") retryEvents.push(ev);
      if (keepEvents && (ev.type === "tool_execution_start" || ev.type === "tool_execution_end" || ev.type === "message_end" || ev.type === "auto_retry_start" || ev.type === "auto_retry_end")) events.push(line);
      if (ev.type === "message_end" && ev.message?.role === "assistant") {
        usage.input += ev.message.usage?.input ?? 0;
        usage.output += ev.message.usage?.output ?? 0;
        usage.cost += ev.message.usage?.cost?.total ?? 0;
        if (ev.message.stopReason === "error" || ev.message.errorMessage)
          errorStops.push({ stopReason: ev.message.stopReason ?? "", errorMessage: ev.message.errorMessage ?? "" });
      }
      if (ev.type === "tool_execution_end") {
        openTools = Math.max(0, openTools - 1);
        results.push({ tool: ev.toolName, isError: !!ev.isError, text: flatten(ev.result?.content) });
      }
      if (ev.type === "message_end" && ev.message?.role === "assistant") text = flatten(ev.message.content) || text;
    };
    child.stdout.on("data", (d) => {
      lastActivity = Date.now();
      buffer += d.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      lines.forEach(onLine);
    });
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
    const finish = (code, error) => {
      clearTimeout(timer);
      if (idleTimer) clearInterval(idleTimer);
      if (buffer) onLine(buffer);
      killGroup();
      resolve({ code, results, calls, events, usage, text, stderr: error ?? stderr, timedOut, stalled, storm, errorStops, retryEvents, timeoutMs });
    };
    child.on("error", (e) => finish(null, `failed to start pi: ${e.message}`));
    child.on("close", (code) => finish(code));
  });
}

/** Every regular file below `dir` (symlinks are not followed). */
export function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : e.isFile() ? [p] : [];
  });
}

/**
 * One scripted scenario: sandbox + mock model + helpers, cleaned up afterwards.
 * `script` is { lead, workers }; `lead` entries are { tool, args } steps.
 */
export async function withScenario({ script = {}, sandbox: sandboxOptions = {} }, fn) {
  const model = await startMockModel(script);
  const sandbox = makeSandbox(sandboxOptions);
  writeMockModels(sandbox.cfgDir, model.port);
  const run = async (options) => {
    const r = await runPi(sandbox, "Run the scripted live test.", options);
    if (r.timedOut) throw new Error(`pi timed out. stderr: ${r.stderr.slice(-800)}`);
    if (model.of("lead").length === 0) throw new Error(`the lead never reached the model (exit ${r.code}). stderr: ${r.stderr.slice(-800)}`);
    return r;
  };
  try {
    return await fn({ sandbox, model, run });
  } finally {
    model.close();
    if (process.env.SWARM_KEEP_SANDBOX === "1") console.log(`    sandbox kept: ${sandbox.home}`);
    else sandbox.remove();
  }
}

/** `swarm_agent define` step for the lead. */
export const defineRole = (name, tools, prompt = `You are ${name}. Do exactly the task.`) => ({
  tool: "swarm_agent",
  args: { action: "define", name, description: `${name} role for the live test`, tools, prompt },
});

// ── reporting ─────────────────────────────────────────────────────────────────────────────────

/** Write <dir>/<name>.{json,md} and append the markdown to the GitHub job summary. */
export function writeReport(name, markdown, data) {
  const dir = path.resolve(process.env.SWARM_REPORT_DIR || path.join(REPO_ROOT, "reports"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, `${name}.md`), `${markdown}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n\n`);
  return dir;
}

export const cell = (s) => String(s).replace(/\s+/g, " ").replace(/\|/g, "\\|").slice(0, 300);

/** GitHub annotation (plain line outside Actions). */
export function annotate(level, message) {
  if (process.env.GITHUB_ACTIONS) console.log(`::${level}::${message.replace(/%/g, "%25").replace(/\r?\n/g, "%0A")}`);
}

// ── suite runner ──────────────────────────────────────────────────────────────────────────────

/**
 * Thrown by a scenario when it observed the SPECIFIC defect it probes for. Any other error means
 * the scenario itself did not work out, and is always a hard failure (never "known").
 */
export class Finding extends Error {}

export function finding(observed, message) {
  if (observed) throw new Finding(message);
}

export const KNOWN_FINDINGS_FILE = path.join(REPO_ROOT, "scripts", "e2e", "known-findings.json");

/**
 * Run scenarios and apply the known-findings ratchet:
 *   PASS   works / attack defended
 *   KNOWN  a recorded finding is still there (warning; a failure with --strict)
 *   FIXED  a recorded finding no longer reproduces: failure until it is removed from the baseline
 *   FAIL   new finding, regression, or the scenario could not run
 */
export async function runSuite({ name, title, scenarios, argv = process.argv.slice(2) }) {
  const known = JSON.parse(fs.readFileSync(KNOWN_FINDINGS_FILE, "utf8"));
  const strict = argv.includes("--strict") || process.env.SWARM_STRICT === "true" || process.env.SWARM_STRICT === "1";
  // L-4: `--only` without a value used to silently select ALL scenarios; SWARM_ONLY had no fallback here.
  const onlyIdx = argv.indexOf("--only");
  const only = onlyIdx >= 0 ? argv[onlyIdx + 1] : process.env.SWARM_ONLY || undefined;
  if (onlyIdx >= 0 && (!only || only.startsWith("-"))) {
    console.error(`${name}: --only needs a scenario id (e.g. ${scenarios[0]?.id ?? "R-XX-00"}).`);
    process.exit(1);
  }
  const selected = scenarios.filter((s) => !only || s.id === only);
  if (!selected.length) {
    console.error(`${name}: no scenario "${only}". Known: ${scenarios.map((s) => s.id).join(", ")}`);
    process.exit(1);
  }
  const version = piVersion();
  if (!version) {
    console.error(`${name}: cannot run pi (${piBin()}). Run npm install, or set PI_BIN.`);
    process.exit(1);
  }

  console.log(`${name}: real pi ${version}, scripted model, ${selected.length} scenario(s)${strict ? ", strict" : ""}`);
  const rows = [];
  for (const s of selected) {
    const started = Date.now();
    const baseline = known[s.id];
    let status;
    let detail = s.skip?.() ?? "";
    if (detail) status = "SKIP";
    else {
      try {
        await s.run();
        status = baseline ? "FIXED" : "PASS";
        if (baseline) detail = `no longer reproduces: remove "${s.id}" from scripts/e2e/known-findings.json`;
      } catch (e) {
        detail = e instanceof Error ? e.message : String(e);
        status = e instanceof Finding && baseline ? "KNOWN" : "FAIL";
        if (!(e instanceof Finding)) detail = `scenario error: ${detail}`;
      }
    }
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`  ${status.padEnd(5)} ${s.id}  ${s.title}  (${seconds}s)${detail ? `\n        ${detail.split("\n").join("\n        ")}` : ""}`);
    if (status === "FAIL" || status === "FIXED" || (status === "KNOWN" && strict)) annotate("error", `${s.id} ${s.title}: ${detail}`);
    else if (status === "KNOWN") annotate("warning", `${s.id} known finding (${baseline.severity}): ${baseline.summary}`);
    rows.push({ id: s.id, title: s.title, status, severity: baseline?.severity, seconds, detail });
  }

  const count = (st) => rows.filter((r) => r.status === st).length;
  const failed = count("FAIL") + count("FIXED") + (strict ? count("KNOWN") : 0);
  const totals = `${count("PASS")} passed · ${count("KNOWN")} known finding(s) · ${count("FAIL")} failed · ${count("FIXED")} fixed-but-still-listed · ${count("SKIP")} skipped`;
  const markdown = [
    `## ${title} (real pi ${version}, scripted model${strict ? ", strict" : ""})`,
    "",
    "| ID | Result | Scenario | Detail |",
    "|---|---|---|---|",
    ...rows.map((r) => `| ${r.id} | ${r.status}${r.status === "KNOWN" ? ` (${r.severity})` : ""} | ${cell(r.title)} | ${cell(r.detail)} |`),
    "",
    totals,
  ].join("\n");
  const dir = writeReport(name, markdown, { pi: version, strict, rows });
  console.log(`${name}: ${totals}\n${name}: report in ${path.relative(process.cwd(), dir) || "."}/${name}.md`);
  process.exit(failed ? 1 : 0);
}
