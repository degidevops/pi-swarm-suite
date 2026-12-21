import * as fs from "node:fs";
import * as path from "node:path";
import { type Usage, addUsage, emptyUsage } from "../types.ts";
import { formatTokens, formatUsd } from "./util.ts";

/**
 * Single source of truth for token/cost accounting across all modes (F-4).
 * When `file` is set, every usage event is appended as one JSON line and reloaded on
 * construction, so budgets survive pi restarts and resumes instead of resetting to zero.
 * Concurrent pi sessions each keep their own in-memory copy; the append-only file is the
 * cross-restart record (exact multi-session accounting is a scheduler concern, not a ledger one).
 */
export class Ledger {
  private total: Usage = emptyUsage();
  private perAgent: Map<string, Usage> = new Map();
  private file?: string;
  /** USD budget (budget.usd, falling back to the legacy budgetUsd alias). */
  readonly budgetUsd?: number;
  /** Total-token budget (input + output). */
  readonly budgetTokens?: number;
  /** Total-turn budget (M-4: budget.turns is enforced, not dead config). */
  readonly budgetTurns?: number;

  constructor(opts?:
    | number
    | {
        budgetUsd?: number;
        budget?: { usd?: number; tokens?: number; turns?: number };
        /** Append-only event file, e.g. <cwd>/.pi/swarm/ledger.jsonl. */
        file?: string;
      },
  ) {
    if (typeof opts === "number") {
      this.budgetUsd = opts;
      return;
    }
    this.budgetUsd = opts?.budget?.usd ?? opts?.budgetUsd;
    this.budgetTokens = opts?.budget?.tokens;
    this.budgetTurns = opts?.budget?.turns;
    this.file = opts?.file;
    if (this.file) this.load();
  }

  add(delta: Partial<Usage> & { agent?: string }, meta?: { label?: string; model?: string }): void {
    this.total = addUsage(this.total, delta);
    if (delta.agent !== undefined) {
      const prev = this.perAgent.get(delta.agent) ?? emptyUsage();
      this.perAgent.set(delta.agent, addUsage(prev, delta));
    }
    if (this.file) this.appendEvent(delta, meta);
  }

  private appendEvent(delta: Partial<Usage> & { agent?: string }, meta?: { label?: string; model?: string }): void {
    const ev = { ts: new Date().toISOString(), label: meta?.label, model: meta?.model, agent: delta.agent, ...delta };
    try {
      fs.mkdirSync(path.dirname(this.file as string), { recursive: true });
      fs.appendFileSync(this.file as string, `${JSON.stringify(ev)}\n`);
    } catch {
      /* best effort: accounting must never break a run */
    }
  }

  private load(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file as string, "utf-8");
    } catch {
      return;
    }
    const file = this.file;
    this.file = undefined; // replay events into memory only — never re-append them
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        this.add(JSON.parse(line) as Partial<Usage> & { agent?: string });
      } catch {
        /* skip corrupt lines */
      }
    }
    this.file = file;
  }

  snapshot(): Usage {
    return { ...this.total };
  }

  snapshotByAgent(): Record<string, Usage> {
    return Object.fromEntries([...this.perAgent.entries()].map(([agent, usage]) => [agent, { ...usage }]));
  }

  agentCost(agent: string): number {
    return this.perAgent.get(agent)?.cost ?? 0;
  }

  exceeded(): boolean {
    return this.blockReason() !== undefined;
  }

  /** Human-readable reason the budget is exhausted, or undefined when spending may continue. */
  blockReason(): string | undefined {
    if (this.budgetUsd !== undefined && this.total.cost >= this.budgetUsd) {
      return `budget exceeded: ${formatUsd(this.total.cost)} of ${formatUsd(this.budgetUsd)} USD`;
    }
    if (this.budgetTokens !== undefined && this.total.input + this.total.output >= this.budgetTokens) {
      return `token budget exceeded: ${formatTokens(this.total.input + this.total.output)} of ${formatTokens(this.budgetTokens)}`;
    }
    if (this.budgetTurns !== undefined && this.total.turns >= this.budgetTurns) {
      return `turn budget exceeded: ${this.total.turns} of ${this.budgetTurns} turns`;
    }
    return undefined;
  }

  /** True when a launch with the given estimated cost would cross the budget (reservation check). */
  wouldExceed(estUsd = 0): boolean {
    if (this.budgetUsd !== undefined && this.total.cost + estUsd > this.budgetUsd) return true;
    return false;
  }

  /** Clear in-memory totals. */
  reset(): void {
    this.total = emptyUsage();
    this.perAgent.clear();
  }

  /** Clear in-memory totals AND delete the persisted event file (`/swarm reset-cost`). */
  purge(): void {
    this.reset();
    if (this.file) {
      try {
        fs.rmSync(this.file, { force: true });
      } catch {
        /* best effort */
      }
    }
  }
}
