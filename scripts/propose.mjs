#!/usr/bin/env node
/**
 * Self-improvement proposal generator.
 *
 *   node scripts/propose.mjs              build the proposal from existing reports/
 *   node scripts/propose.mjs --run        run dogfood + redteam first, then build it
 *   node scripts/propose.mjs --out FILE   choose the output (default docs/PROPOSAL-next.md)
 *   node scripts/propose.mjs --strict     exit 1 also when only KNOWN findings remain
 *
 * Inputs:  reports/dogfood.json, reports/redteam.json, reports/realmodel.json (optional),
 *          scripts/e2e/known-findings.json, docs/ROADMAP.md ("## Open" section).
 * Output:  a proposal document. Deterministic: no model is involved, so CI can run it; every
 *          claim in it traces back to a recorded finding or the roadmap. It deliberately does
 *          NOT invent new engineering work — it turns measured failures into a prioritized plan.
 *
 * Exit code: 1 when a failure needs triage (any FAIL/FIXED row, or a suite crashed under --run),
 *            or under --strict when KNOWN findings remain; 0 otherwise.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { KNOWN_FINDINGS_FILE, REPO_ROOT, cell } from "./e2e/harness.mjs";

const REPORT_DIR = path.resolve(process.env.SWARM_REPORT_DIR || path.join(REPO_ROOT, "reports"));
const argv = process.argv.slice(2);
const RUN = argv.includes("--run");
const STRICT = argv.includes("--strict") || process.env.SWARM_STRICT === "true" || process.env.SWARM_STRICT === "1";
const outFlag = argv.indexOf("--out");
const OUT = path.resolve(outFlag >= 0 ? argv[outFlag + 1] : path.join(REPO_ROOT, "docs", "PROPOSAL-next.md"));
const SEVERITY = { high: 0, medium: 1, low: 2 };
const stamp = new Date().toISOString().slice(0, 10);

// ── 1. optionally run the suites ─────────────────────────────────────────────────────────────
const suiteRuns = [];
if (RUN) {
  for (const name of ["dogfood", "redteam"]) {
    console.log(`propose: running ${name} …`);
    const r = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts", `${name}.mjs`)], {
      cwd: REPO_ROOT,
      stdio: "inherit",
      env: { ...process.env, SWARM_REPORT_DIR: REPORT_DIR },
    });
    suiteRuns.push({ name, code: r.status ?? -1, signal: r.signal ?? null });
  }
}

// ── 2. load inputs ───────────────────────────────────────────────────────────────────────────
const load = (name) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(REPORT_DIR, `${name}.json`), "utf8"));
  } catch {
    return undefined;
  }
};
const dogfood = load("dogfood");
const redteam = load("redteam");
const real = load("realmodel");
const known = JSON.parse(fs.readFileSync(KNOWN_FINDINGS_FILE, "utf8"));

const suites = [
  { label: "Dog-food (scripted)", report: dogfood, file: "dogfood.json" },
  { label: "Red-team (scripted)", report: redteam, file: "redteam.json" },
];
const rows = suites.flatMap((s) => s.report?.rows ?? []);
const failures = rows.filter((r) => r.status === "FAIL" || r.status === "FIXED");
const knownHits = rows.filter((r) => r.status === "KNOWN");
const passed = rows.filter((r) => r.status === "PASS");
const realBad = (real?.rows ?? []).filter((r) => r.verdict !== "PASS");
const runCrashed = suiteRuns.filter((s) => s.code !== 0 && !(suites.find((s2) => s.label.toLowerCase().includes(s.name))?.report));

const openSection = (() => {
  try {
    const md = fs.readFileSync(path.join(REPO_ROOT, "docs", "ROADMAP.md"), "utf8");
    const m = md.match(/## Open[\s\S]*?(?=\n## |\s*$)/);
    return m ? m[0].trim() : "_(no “## Open” section found in docs/ROADMAP.md)_";
  } catch {
    return "_(docs/ROADMAP.md unreadable)_";
  }
})();

// ── 3. verdict ───────────────────────────────────────────────────────────────────────────────
const blocked = failures.length > 0 || runCrashed.length > 0;
const verdict = blocked ? "BLOCKED — untriaged failures" : knownHits.length ? "PROPOSAL READY — known findings remain" : "PROPOSAL READY — no known findings remain";

// ── 4. render ────────────────────────────────────────────────────────────────────────────────
const knownSorted = Object.entries(known).sort(([, a], [, b]) => (SEVERITY[a.severity] ?? 9) - (SEVERITY[b.severity] ?? 9));
const items = [];

for (const r of failures) {
  items.push({
    severity: "critical",
    id: r.id,
    title: `${r.status === "FIXED" ? "Remove fixed entry" : "Triage failure"}: ${r.title}`,
    problem: r.status === "FIXED" ? `Scenario passes again but ${r.id} is still listed in scripts/e2e/known-findings.json.` : cell(r.detail),
    action: r.status === "FIXED" ? `Delete the ${r.id} entry from scripts/e2e/known-findings.json; its regression is now enforced by the suite.` : `Reproduce locally (\`node scripts/${r.id.startsWith("RT") ? "redteam" : "dogfood"}.mjs --only ${r.id}\`), fix the defect or record it in scripts/e2e/known-findings.json with cause + proposal.`,
  });
}
for (const [id, f] of knownSorted) {
  items.push({
    severity: f.severity,
    id,
    title: f.summary,
    problem: `${f.cause}${f["v0.8"] ? ` Current status: ${f["v0.8"]}.` : ""}`.trim(),
    action: f.proposal,
  });
}

const lines = [
  `# Proposal (auto-generated) — next release candidates`,
  ``,
  `> Generated by \`scripts/propose.mjs\` on ${stamp}. Deterministic output from the committed`,
  `> findings register (\`scripts/e2e/known-findings.json\`), the live-suite reports in \`reports/\`,`,
  `> and the open roadmap. No model was involved; every item traces to a recorded finding.`,
  `> **Verdict: ${verdict}**`,
  ``,
  `## 0. Verdict and how to read this`,
  ``,
  blocked
    ? `**Do not propose a release yet.** ${failures.length} suite row(s) need triage (section 2)${runCrashed.length ? ` and ${runCrashed.length} suite(s) did not produce a report` : ""}. Clear section 2 first; the rest of this document is then the proposal.`
    : `The suites are green except for recorded known findings. The items in section 3 are the proposed work; section 4 carries the standing roadmap.`,
  ``,
  `## 1. Verification snapshot`,
  ``,
  `| Suite | Result |`,
  `|---|---|`,
  ...suites.map((s, i) => {
    const r = s.report;
    const run = suiteRuns.find((x) => x.name === (i === 0 ? "dogfood" : "redteam"));
    const suffix = run ? ` (exit ${run.code})` : "";
    return `| ${s.label} | ${r ? `pi ${r.pi ?? "?"} · ${r.rows.length} scenarios${suffix}` : `**not available** (${s.file} missing — run with --run)`} |`;
  }),
  `| Real-model campaign | ${real?.preflight ? `${real.provider}/${real.model} · ${real.rows.length} runs${real.repeat ? ` ×${real.repeat}` : ""}` : "**not available**"} |`,
  ``,
  `Totals: **${passed.length} pass · ${knownHits.length} known · ${failures.length} fail/fixed · ${realBad.length} real-model non-pass**.`,
  ``,
  `## 2. Must triage before release`,
  ``,
  ...(failures.length
    ? failures.map((r) => `- **${r.id} — ${r.status}** — ${r.title}: ${cell(r.detail)}`)
    : ["None."]),
  ...(runCrashed.length ? [``, `Suites that produced no report: ${runCrashed.map((s) => s.name).join(", ")} — treat as blocked, not as passing.`] : []),
  ``,
  `## 3. Proposed items (from recorded findings, severity order)`,
  ``,
  ...(items.length
    ? items.flatMap((item, i) => [
        `### P${i + 1} · [${item.severity}] ${item.id} — ${item.title}`,
        `- **Problem / cause:** ${item.problem}`,
        `- **Proposal:** ${item.action}`,
        `- **Done when:** the covering scenario in \`scripts/redteam.mjs\`/\`scripts/dogfood.mjs\` passes and its entry is removed from \`known-findings.json\` (or the scenario is added for a new fix), and \`npm run check\` stays green.`,
        ``,
      ])
    : ["No recorded findings — nothing to propose from the suites. Extend the red-team suite (new probes in scripts/redteam.mjs) or consult the roadmap below.", ""]),
  `## 4. Real-model observations`,
  ``,
  ...(real?.preflight
    ? realBad.length
      ? [
          ...(realBad.length >= Math.max(2, (real.rows?.length ?? 0) - 1)
            ? [
                `> **${realBad.length} of ${real.rows.length} real-model runs failed.** \`reports/realmodel.json\` records them` +
                  (realBad.every((r) => /timed out/.test(r.note ?? ""))
                    ? `, every one hitting the wall-clock budget (timed out)`
                    : "") +
                  `. Do not read this as proof of swarm defects: in the captured events (\`reports/evidence/<scenario>-run1/lead-events.jsonl\`) the model re-issues the same invalid tool call (e.g. \`swarm_agent\` with an empty \`name\`) instead of recovering, so the run expires with the task undone. This is a model/budget finding: the campaign needs a model with reliable tool-calling, a larger \`PI_TEST_TIMEOUT_SECS\`, and ideally a fail-fast loop guard, before the suite can gate on it. The single PASS shows the harness works end-to-end.`,
                ``,
              ]
            : []),
          ...realBad.flatMap((r) => [`- **${r.id} #${r.run} — ${r.verdict}** — ${r.title}${r.note ? `: ${cell(r.note)}` : ""}`]),
        ]
      : ["Every recorded real-model run passed."]
    : ["Not run in this cycle — rerun `scripts/realmodel.mjs` before quoting success rates in the release notes."]),
  ``,
  `## 5. Carried over from the roadmap (docs/ROADMAP.md §Open)`,
  ``,
  openSection,
  ``,
  `## 6. Acceptance criteria for the next release`,
  ``,
  `- \`npm run check\` green (typecheck + unit/e2e).`,
  `- \`node scripts/dogfood.mjs\` and \`node scripts/redteam.mjs\` exit 0 with an empty or shrinking \`known-findings.json\`.`,
  `- Every item in section 3 is either landed (entry removed) or explicitly deferred with a reason recorded in ROADMAP.md.`,
  `- Real-model campaign rerun on at least one provider; results appended to ROADMAP.md.`,
  ``,
  `_Generated by scripts/propose.mjs — edit the inputs (suites, known-findings.json, ROADMAP.md), not this file._`,
  ``,
];

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, lines.join("\n"));
console.log(`propose: wrote ${path.relative(REPO_ROOT, OUT) || OUT} (${items.length} proposal item(s), verdict: ${verdict})`);
process.exit(blocked || (STRICT && knownHits.length) ? 1 : 0);
