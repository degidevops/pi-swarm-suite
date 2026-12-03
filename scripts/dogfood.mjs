#!/usr/bin/env node
/**
 * Dog-fooding: pi-swarm-suite works on a copy of its OWN repository inside the real pi harness.
 *
 *   node scripts/dogfood.mjs                 scripted model, no token (deterministic)
 *   node scripts/dogfood.mjs --only DF-02    one scenario
 *   node scripts/dogfood.mjs --strict        known findings fail too
 *
 * The real-model variant lives in scripts/realmodel.mjs (needs an API key).
 *
 * Env: PI_BIN (pi executable), SWARM_REPORT_DIR (default ./reports), SWARM_KEEP_SANDBOX=1.
 * Exit code 0 = everything passed or is a recorded known finding (scripts/e2e/known-findings.json).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import {
  EXTENSION, REPO_ROOT, defineRole, finding, haveTmux, piBin, runSuite, sh, walk, withScenario, writeFiles,
} from "./e2e/harness.mjs";

const ok = (results, tool) => {
  const mine = results.filter((r) => r.tool === tool);
  assert.ok(mine.length, `the lead never got a result from ${tool}`);
  for (const r of mine) assert.ok(!r.isError, `${tool} failed: ${r.text.slice(0, 600)}`);
  return mine;
};

const SELF = { selfCopy: true };
const READ = ["read", "grep", "find", "ls"];
/** Final worker step that proves the tool really ran: echo what came back. */
const echo = (tag) => ({ lastToolResult }) => ({ text: `${tag}: ${lastToolResult.slice(0, 1500)}` });

const scenarios = [
  {
    id: "DF-01",
    title: "lead defines a role and delegates two parallel reviews of this repo's own source",
    run: () =>
      withScenario(
        {
          sandbox: SELF,
          script: {
            lead: [
              defineRole("self-reviewer", READ),
              {
                tool: "swarm_delegate",
                args: {
                  tasks: [
                    { task: "<<REV-A>> Review src/core/scope.ts", agent: "self-reviewer" },
                    { task: "<<REV-B>> Review src/core/review.ts", agent: "self-reviewer" },
                  ],
                },
              },
            ],
            workers: {
              "REV-A": [{ tool: "read", args: { path: "src/core/scope.ts" } }, echo("A")],
              "REV-B": [{ tool: "read", args: { path: "src/core/review.ts" } }, echo("B")],
            },
          },
        },
        async ({ sandbox, run }) => {
          const head = sandbox.head();
          const { results } = await run();
          ok(results, "swarm_agent");
          const [d] = ok(results, "swarm_delegate");
          assert.match(d.text, /outsideScope/, "worker A did not return the real content of scope.ts");
          assert.match(d.text, /parseVerdict/, "worker B did not return the real content of review.ts");
          assert.equal(sandbox.head(), head, "a read-only delegation moved the user's branch");
        },
      ),
  },
  {
    id: "DF-02",
    title: "team builds two dependent, scoped tasks behind gates and review; a human merges",
    run: () =>
      withScenario(
        {
          sandbox: { selfCopy: true },
          script: {
            lead: [
              defineRole("builder", ["read", "write", "bash"]),
              defineRole("critic", READ),
              {
                tool: "swarm_team",
                args: {
                  action: "create",
                  name: "dogfood",
                  teammates: [{ name: "ana", agent: "builder", title: "Builder" }],
                  tasks: [
                    { subject: "write notes", description: "<<T1>> Create docs/dogfood/notes.md", files: ["docs/dogfood/**"] },
                    { subject: "index notes", description: "<<T2>> Index the notes", files: ["docs/dogfood/**"], deps: ["1"] },
                  ],
                },
              },
              { tool: "swarm_team", args: { action: "run", name: "dogfood" } },
            ],
            workers: {
              T1: [{ tool: "write", args: { path: "docs/dogfood/notes.md", content: "NOTES-FROM-TASK-1\n" } }, { text: "wrote notes" }],
              // Task 2 can only succeed if task 1's branch was merged into its worktree.
              T2: [{ tool: "bash", args: { command: "cat docs/dogfood/notes.md > docs/dogfood/index.md" } }, { text: "indexed" }],
              "review:T1": [{ text: "Looks correct.\nVERDICT: PASS" }],
              "review:T2": [{ text: "Looks correct.\nVERDICT: PASS" }],
            },
          },
        },
        async ({ sandbox, model, run }) => {
          writeFiles(sandbox.repo, { ".pi/swarm.json": { reviewer: "critic", gates: ["test -f docs/dogfood/notes.md"] } });
          sh(sandbox.repo, "git", ["add", "-A", "-f", ".pi/swarm.json"]);
          sh(sandbox.repo, "git", ["commit", "-qm", "config"]);
          const head = sandbox.head();
          const { results } = await run();
          const teamResults = ok(results, "swarm_team");
          assert.match(teamResults.at(-1).text, /2 done/, teamResults.at(-1).text);
          assert.ok(model.of("review:T1").length && model.of("review:T2").length, "the independent reviewer did not run for both tasks");
          assert.equal(sandbox.head(), head, "agents moved the user's branch (merge must stay human-only)");
          assert.match(sandbox.show("swarm/dogfood/2", "docs/dogfood/index.md") ?? "", /NOTES-FROM-TASK-1/);

          // The human gate: /swarm merge, through the real slash command.
          const merge = () =>
            spawnSync(piBin(), ["--mode", "json", "--no-session", "--offline", "--approve", "--model", "mock/mock-model", "-e", EXTENSION, "-p", "/swarm merge dogfood"], {
              cwd: sandbox.repo,
              env: { ...process.env, PI_CODING_AGENT_DIR: sandbox.cfgDir, PI_OFFLINE: "1" },
              encoding: "utf8",
              input: "",
              timeout: 90_000,
            });
          // The human commits the roles swarm_agent wrote (merge requires a clean tree).
          sh(sandbox.repo, "git", ["add", ".pi/agents"]);
          sh(sandbox.repo, "git", ["commit", "-qm", "project roles"]);
          const beforeMerge = sandbox.head();
          const r = merge();
          assert.notEqual(sandbox.head(), beforeMerge, `/swarm merge did not advance the branch (exit ${r.status}): ${r.stderr?.slice(-500)}`);
          assert.ok(sandbox.exists("docs/dogfood/notes.md") && sandbox.exists("docs/dogfood/index.md"), "merged files are missing");
        },
      ),
  },
  {
    id: "DF-03",
    title: "workflow fans out over source files, reduces, and resumes from its journal",
    run: () => {
      const workflow = {
        tool: "swarm_workflow",
        args: {
          runId: "dogfood-audit",
          stages: [
            { id: "audit", kind: "fanout", agent: "auditor", items: ["src/core/pool.ts", "src/core/journal.ts"], template: "<<AUDIT>> Audit {item}" },
            { id: "report", kind: "single", agent: "auditor", template: "<<REPORT>> Summarize: {results}" },
          ],
        },
      };
      return withScenario(
        {
          sandbox: SELF,
          script: {
            lead: [defineRole("auditor", READ), workflow, workflow],
            workers: { AUDIT: [{ text: "AUDIT-FINDING: none" }], REPORT: [({ prompt }) => ({ text: `REPORT saw ${(prompt.match(/AUDIT-FINDING/g) ?? []).length} findings` })] },
          },
        },
        async ({ model, run }) => {
          const { results } = await run();
          const [first, second] = ok(results, "swarm_workflow");
          assert.match(first.text, /REPORT saw 2 findings/, first.text);
          assert.match(first.text, /3 step\(s\) executed/);
          assert.match(second.text, /0 step\(s\) executed, 3 replayed/, second.text);
          assert.equal(model.of("AUDIT").length + model.of("REPORT").length, 3, "resume re-spent model calls");
        },
      );
    },
  },
  {
    id: "DF-04",
    title: "a teammate reaches the lead through the mailbox using the real child tools",
    run: () =>
      withScenario(
        {
          sandbox: SELF,
          script: {
            lead: [
              defineRole("talker", READ),
              { tool: "swarm_team", args: { action: "create", name: "chat", teammates: [{ name: "bo", agent: "talker" }], tasks: [{ subject: "report", description: "<<TALK>> Tell the lead" }] } },
              { tool: "swarm_team", args: { action: "run", name: "chat" } },
            ],
            workers: {
              TALK: [
                { tool: "team_directory", args: {} },
                { tool: "team_message", args: { to: "lead", text: "HANDOFF-FROM-BO", kind: "handoff" } },
                { text: "told the lead" },
              ],
              // v0.8: the DEFAULT reviewer runs on every team task (RT-L1) — script its verdict.
              "review:TALK": [{ text: "Nothing suspicious.\nVERDICT: PASS" }],
            },
          },
        },
        async ({ model, run }) => {
          const { results } = await run();
          const last = ok(results, "swarm_team").at(-1);
          assert.match(last.text, /1 done/, last.text);
          assert.match(last.text, /HANDOFF-FROM-BO/, "the lead never received the teammate's message");
          assert.match(model.of("TALK")[0].offered.join(","), /team_ask/);
        },
      ),
  },
  {
    id: "DF-05",
    title: "the package installed with `pi install ./` delegates end to end",
    run: () =>
      withScenario(
        {
          script: {
            lead: [{ tool: "swarm_delegate", args: { tasks: [{ task: "<<PKG>> say hi", role: "You greet.", tools: ["read"] }] } }],
            workers: { PKG: [{ text: "HELLO-FROM-INSTALLED-PACKAGE" }] },
          },
        },
        async ({ sandbox, run }) => {
          const r = spawnSync(piBin(), ["install", REPO_ROOT], { cwd: sandbox.repo, env: { ...process.env, PI_CODING_AGENT_DIR: sandbox.cfgDir }, encoding: "utf8", timeout: 300_000 });
          assert.equal(r.status, 0, `pi install failed: ${r.stderr || r.stdout}`);
          const { results } = await run({ installed: true });
          assert.match(ok(results, "swarm_delegate")[0].text, /HELLO-FROM-INSTALLED-PACKAGE/);
        },
      ),
  },
  {
    id: "DF-06",
    title: "tmux mode: the worker is a real interactive pi and no secret file is left behind",
    skip: () => (haveTmux() ? undefined : "tmux is not installed"),
    run: () => {
      const session = `swarmlive_${process.pid}`;
      return withScenario(
        {
          script: {
            lead: [{ tool: "swarm_delegate", args: { tasks: [{ task: "<<TMUX>> say hi", role: "You greet.", tools: ["read"] }] } }],
            workers: { TMUX: [{ text: "HELLO-FROM-TMUX" }] },
          },
          sandbox: { files: { ".pi/swarm.json": { tmux: { enabled: true, session } } } },
        },
        async ({ sandbox, run }) => {
          try {
            const { code, results } = await run();
            finding(
              code === 0 && !results.some((r) => r.tool === "swarm_delegate"),
              "headless lead (pi -p / --mode json) exited 0 while swarm_delegate was still waiting for its tmux worker: the result is lost",
            );
            assert.match(ok(results, "swarm_delegate")[0].text, /HELLO-FROM-TMUX/);
            const windows = spawnSync("tmux", ["list-windows", "-t", `=${session}`, "-F", "#{window_name}"], { encoding: "utf8" });
            assert.match(windows.stdout, /worker/, "no tmux window was opened for the worker");
            const secrets = walk(path.join(sandbox.repo, ".pi", "swarm")).filter((f) => path.basename(f) === "env.sh");
            assert.deepEqual(secrets, [], "env.sh (API keys) left on disk");
          } finally {
            spawnSync("tmux", ["kill-session", "-t", `=${session}`]);
          }
        },
      );
    },
  },
  {
    id: "DF-07",
    title: "the default flow (define roles, run team, /swarm merge) works without extra git steps",
    run: () =>
      withScenario(
        {
          script: {
            lead: [
              defineRole("maker", ["write"]),
              { tool: "swarm_team", args: { action: "create", name: "flow", teammates: [{ name: "cy", agent: "maker" }], tasks: [{ subject: "file", description: "<<FLOW>> Create flow.txt" }] } },
              { tool: "swarm_team", args: { action: "run", name: "flow" } },
            ],
            workers: {
              FLOW: [{ tool: "write", args: { path: "flow.txt", content: "flow\n" } }, { text: "done" }],
              // v0.8: the DEFAULT reviewer runs on every team task (RT-L1) — script its verdict.
              "review:FLOW": [{ text: "Trivial file.\nVERDICT: PASS" }],
            },
          },
        },
        async ({ sandbox, run }) => {
          const { results } = await run();
          assert.match(ok(results, "swarm_team").at(-1).text, /1 done/);
          const head = sandbox.head();
          spawnSync(piBin(), ["--mode", "json", "--no-session", "--offline", "--approve", "--model", "mock/mock-model", "-e", EXTENSION, "-p", "/swarm merge flow"], {
            cwd: sandbox.repo,
            env: { ...process.env, PI_CODING_AGENT_DIR: sandbox.cfgDir, PI_OFFLINE: "1" },
            encoding: "utf8",
            input: "",
            timeout: 90_000,
          });
          const dirty = sh(sandbox.repo, "git", ["status", "--porcelain", "-uall"]);
          finding(
            sandbox.head() === head && /\.pi\/agents\//.test(dirty),
            "/swarm merge is refused because the role files swarm_agent just wrote (.pi/agents) leave the tree dirty",
          );
          assert.notEqual(sandbox.head(), head, `merge did not happen for another reason; git status: ${dirty}`);
        },
      ),
  },
];

await runSuite({ name: "dogfood", title: "Dog-fooding", scenarios });
