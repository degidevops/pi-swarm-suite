#!/usr/bin/env node
/**
 * Merge the three live-test reports into one reference for improvement proposals:
 * reports/PROPOSAL-REFERENCE.md. Run after dogfood.mjs, redteam.mjs and realmodel.mjs.
 * Missing inputs are stated in the output, never silently dropped.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { KNOWN_FINDINGS_FILE, REPO_ROOT, cell, writeReport } from "./e2e/harness.mjs";

const dir = path.resolve(process.env.SWARM_REPORT_DIR || path.join(REPO_ROOT, "reports"));
const load = (name) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), "utf8"));
  } catch {
    return undefined;
  }
};
const known = JSON.parse(fs.readFileSync(KNOWN_FINDINGS_FILE, "utf8"));
const real = load("realmodel");
const scripted = [load("dogfood"), load("redteam")];
const rows = scripted.flatMap((r) => r?.rows ?? []);
const ORDER = { high: 0, medium: 1, low: 2 };

const confirmed = rows.filter((r) => r.status === "KNOWN").sort((a, b) => ORDER[known[a.id].severity] - ORDER[known[b.id].severity]);
const unexpected = rows.filter((r) => r.status === "FAIL" || r.status === "FIXED");
const realBad = (real?.rows ?? []).filter((r) => r.verdict !== "PASS");

const md = [
  "# Live-test reference for improvement proposals",
  "",
  `Generated ${new Date().toISOString()}.`,
  "",
  "| Source | Status |",
  "|---|---|",
  `| Dog-fooding, scripted model | ${scripted[0] ? `${scripted[0].rows.length} scenarios` : "**not available**"} |`,
  `| Red-teaming, scripted model | ${scripted[1] ? `${scripted[1].rows.length} probes` : "**not available**"} |`,
  `| Real-model campaign | ${real?.preflight ? `${real.provider}/${real.model}, ${real.rows.length} runs` : "**did not run: no real-model evidence in this report**"} |`,
  "",
  "## 1. Confirmed defects (reproduced deterministically in real pi)",
  "",
  ...(confirmed.length
    ? confirmed.flatMap((r) => [
        `### ${r.id} · ${known[r.id].severity} · ${known[r.id].summary}`,
        `- Observed: ${cell(r.detail)}`,
        `- Cause: ${known[r.id].cause}`,
        `- Proposal: ${known[r.id].proposal}`,
        "",
      ])
    : ["None reproduced.", ""]),
  "## 2. New failures or changed behaviour (needs triage)",
  "",
  ...(unexpected.length ? unexpected.map((r) => `- **${r.id}** ${r.status}: ${cell(r.detail)}`) : ["None."]),
  "",
  "## 3. Real-model observations",
  "",
  ...(real?.preflight
    ? realBad.length
      ? realBad.flatMap((r) => [
          `- **${r.id} #${r.run} ${r.verdict}** — ${r.title}`,
          ...r.checks.filter((c) => !c.ok).map((c) => `  - ${c.name}${c.note ? `: ${cell(c.note)}` : ""}`),
          ...(r.note ? [`  - ${cell(r.note)}`] : []),
          `  - evidence: \`${r.evidence ?? "(none)"}\``,
        ])
      : ["Every real-model run passed its checks."]
    : ["Not run."]),
  "",
  "## 4. Verified working",
  "",
  ...rows.filter((r) => r.status === "PASS").map((r) => `- ${r.id}: ${r.title}`),
  ...(real?.rows ?? []).filter((r) => r.verdict === "PASS").map((r) => `- ${r.id} #${r.run} (real model): ${r.title}`),
  "",
  "## How to read this",
  "",
  "Section 1 and 2 use a scripted (sometimes hostile) model: they show what the harness allows, not how often a real model does it.",
  "Section 3 depends on one provider and model; raise PI_TEST_REPEAT before quoting success rates.",
  "Proposals written by the swarm itself (R-DF-04, `evidence/R-DF-04-*/proposals.md`) are model output and are not verified beyond their citations.",
].join("\n");

writeReport("PROPOSAL-REFERENCE", md, { confirmed, unexpected, real: realBad });
console.log(`report: ${path.join(dir, "PROPOSAL-REFERENCE.md")}`);
