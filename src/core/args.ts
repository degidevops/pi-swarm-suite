/**
 * Argument normalisation for model-produced tool calls (wired as `prepareArguments`, which pi runs BEFORE schema
 * validation). Weaker models routinely: drop or rename a field ("role" instead of "name"), send arrays as JSON
 * strings or comma lists, send numbers where ids are strings (deps: [1, 2]), or send "true" instead of true.
 * Every helper is total: it never throws and leaves values it does not understand untouched, so schema validation
 * and the tool's own checks still report the real problem.
 */

import { isSafeName } from "./util.ts";

export type Obj = Record<string, unknown>;

export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const blank = (v: unknown): boolean => v === undefined || v === null || (typeof v === "string" && !v.trim());

/** Parse a JSON string holding an object/array ("[...]" / "{...}"); anything else is returned unchanged. */
export function parseJsonish(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (!(t.startsWith("[") || t.startsWith("{"))) return v;
  try {
    return JSON.parse(t);
  } catch {
    return v;
  }
}

/** number/boolean -> string (ids such as taskId: 1). */
export function asString(v: unknown): unknown {
  return typeof v === "number" || typeof v === "boolean" ? String(v) : v;
}

/** "true"/"false"/"yes"/"no" -> boolean. */
export function asBool(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const t = v.trim().toLowerCase();
  if (t === "true" || t === "yes") return true;
  if (t === "false" || t === "no") return false;
  return v;
}

export function asNumber(v: unknown): unknown {
  if (typeof v !== "string" || !v.trim()) return v;
  const n = Number(v);
  return Number.isFinite(n) ? n : v;
}

/** JSON array string, comma/newline list, single value or array of numbers -> string[]. */
export function asStringArray(v: unknown): unknown {
  let x = parseJsonish(v);
  if (typeof x === "string") x = x.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
  else if (typeof x === "number") x = [String(x)];
  if (Array.isArray(x)) return x.map((e) => asString(e));
  return x;
}

/** JSON array string or a single object -> array of objects (the objects themselves are returned as parsed). */
export function asObjArray(v: unknown): unknown {
  const x = parseJsonish(v);
  if (isObj(x)) return [x];
  return x;
}

/** If `key` is blank, take the first non-blank alias (and drop all aliases). Mutates `o`. */
export function alias(o: Obj, key: string, aliases: string[]): void {
  if (blank(o[key])) {
    for (const a of aliases) {
      if (!blank(o[a])) {
        o[key] = o[a];
        break;
      }
    }
  }
  for (const a of aliases) if (a !== key) delete o[a];
}

/** Apply a coercer to the listed keys of `o` (only when present). Mutates `o`. */
export function coerce(o: Obj, keys: string[], fn: (v: unknown) => unknown): void {
  for (const k of keys) if (o[k] !== undefined) o[k] = fn(o[k]);
}

/** Shallow-copy the raw args into a mutable object; non-objects (or a JSON string of one) are returned as-is. */
export function begin(raw: unknown): Obj | undefined {
  const x = parseJsonish(raw);
  return isObj(x) ? { ...x } : undefined;
}

/** Map each element of o[key] (after asObjArray) through `fn` on a copy. Mutates `o`. */
export function eachObj(o: Obj, key: string, fn: (item: Obj) => void): void {
  if (o[key] === undefined) return;
  const arr = asObjArray(o[key]);
  o[key] = Array.isArray(arr) ? arr.map((e) => (isObj(e) ? (() => { const c = { ...e }; fn(c); return c; })() : e)) : arr;
}

// ── per-tool normalisers ──────────────────────────────────────────────────────────────────────────

const TASK_TEXT = ["prompt", "instructions", "instruction", "description", "message"];

export function prepareAgentArgs(raw: unknown): unknown {
  const o = begin(raw);
  if (!o) return raw;
  alias(o, "name", ["role", "role_name", "roleName", "agent", "agent_name", "agentName", "id", "title", "label", "identifier"]);
  coerce(o, ["name"], asString);
  // H-1 (AUDIT-0.8-realmodel): pi validates AFTER prepareArguments, so a blank `name` must be dropped here —
  // otherwise `minLength: 1` rejects "" with a generic error before execute() can derive a name from
  // from/description or emit the teachable "what arrived" error (the observed 80-retry loop).
  if (blank(o.name)) delete o.name;
  alias(o, "prompt", ["system_prompt", "systemPrompt", "instructions"]);
  coerce(o, ["tools"], asStringArray);
  coerce(o, ["overwrite"], asBool);
  return o;
}

export function prepareDelegateArgs(raw: unknown): unknown {
  const o = begin(raw);
  if (!o) return raw;
  alias(o, "tasks", ["task_list", "taskList", "jobs"]);
  alias(o, "async", ["background"]);
  alias(o, "resumeFrom", ["resume_from", "resume"]);
  alias(o, "thinkingLevel", ["thinking_level", "thinking"]);
  alias(o, "timeoutMinutes", ["timeout_minutes", "timeout"]);
  alias(o, "showThinking", ["show_thinking"]);
  alias(o, "task", ["guidance", "additional_guidance"]);
  eachObj(o, "tasks", (t) => {
    alias(t, "task", TASK_TEXT);
    alias(t, "agent", ["agent_name", "agentName", "name"]);
    coerce(t, ["tools"], asStringArray);
    coerce(t, ["worktree"], asBool);
  });
  coerce(o, ["chain", "async", "showThinking"], asBool);
  coerce(o, ["timeoutMinutes"], asNumber);
  coerce(o, ["resumeFrom", "thinkingLevel", "cwd", "task"], asString);
  return o;
}

export function prepareWaitArgs(raw: unknown): unknown {
  const o = begin(raw);
  if (!o) return raw;
  alias(o, "runId", ["run_id", "run", "id"]);
  alias(o, "timeoutSec", ["timeout_sec", "timeoutSeconds", "timeout"]);
  coerce(o, ["runId"], asString);
  coerce(o, ["timeoutSec"], asNumber);
  return o;
}

export function prepareCancelArgs(raw: unknown): unknown {
  const o = begin(raw);
  if (!o) return raw;
  alias(o, "runId", ["run_id", "run", "id"]);
  coerce(o, ["runId"], asString);
  return o;
}

export function prepareTeamArgs(raw: unknown): unknown {
  const o = begin(raw);
  if (!o) return raw;
  alias(o, "name", ["team", "team_name", "teamName"]);
  alias(o, "to", ["recipient", "teammate"]);
  alias(o, "text", ["message", "content", "body"]);
  alias(o, "subject", ["title"]);
  // L-2 (AUDIT-0.8-realmodel): top-level `description` is required for action:"team_task_add"; recover it from
  // the spellings models use for task text (no collision: the top-level schema has no `task`/`instructions`/`details`).
  alias(o, "description", ["task", "instructions", "details"]);
  coerce(o, ["taskId", "to", "text"], asString);
  coerce(o, ["background", "plan"], asBool);
  coerce(o, ["deps", "files"], asStringArray);
  eachObj(o, "teammates", (m) => {
    alias(m, "name", ["teammate", "member", "id"]);
    alias(m, "systemPrompt", ["system_prompt", "prompt", "instructions"]);
    coerce(m, ["owns", "tools"], asStringArray);
  });
  eachObj(o, "tasks", (t) => {
    alias(t, "subject", ["title", "name"]);
    alias(t, "description", ["task", "prompt", "instructions", "details"]);
    coerce(t, ["deps", "files"], asStringArray);
    coerce(t, ["plan"], asBool);
  });
  return o;
}

export function prepareWorkflowArgs(raw: unknown): unknown {
  const o = begin(raw);
  if (!o) return raw;
  eachObj(o, "stages", (s) => {
    alias(s, "id", ["name", "stage", "stage_id", "stageId"]);
    alias(s, "template", ["prompt", "task", "instructions"]);
    alias(s, "systemPrompt", ["system_prompt"]);
    // M-2 (AUDIT-0.8-realmodel): `role` is ambiguous — a safe name means the stage's `agent` (mapping it into
    // systemPrompt silently ran workers with a nonsense system prompt); only free text is an inline prompt.
    // An explicit systemPrompt/system_prompt always wins over the ambiguous `role`.
    const roleText = typeof s.role === "string" ? s.role.trim() : "";
    if (blank(s.systemPrompt) && roleText) {
      if (isSafeName(roleText)) {
        if (blank(s.agent)) s.agent = roleText;
      } else {
        s.systemPrompt = roleText;
      }
    }
    delete s.role;
    coerce(s, ["agent", "from"], asString);
    // H-1 pattern (CI run 50993354687 R-DF-04): the model sent from:"" — a blank `from` is the same as
    // no `from`; drop it instead of failing validation on an empty stage reference.
    if (blank(s.from)) delete s.from;
    coerce(s, ["items", "tools"], asStringArray);
    coerce(s, ["worktree"], asBool);
    coerce(s, ["concurrency"], asNumber);
    // kind is the field models forget most; it is implied by `items`.
    if (blank(s.kind)) s.kind = Array.isArray(s.items) && s.items.length ? "fanout" : "single";
  });
  coerce(o, ["background"], asBool);
  coerce(o, ["runId"], asString);
  // Recovery (R-DF-04): models put the fanout `items` at the top level instead of inside the stage.
  // When exactly one stage lacks items, the intent is unambiguous — move them in; otherwise drop them.
  // The top-level value may also be a JSON string / comma list (the same shape stage items arrive in).
  {
    const top = asStringArray(o.items);
    if (Array.isArray(top) && Array.isArray(o.stages)) {
      const missing = o.stages.filter((s: unknown) => {
        if (!s || typeof s !== "object") return false;
        const items = (s as { items?: unknown }).items;
        return !(Array.isArray(items) && items.length > 0);
      });
      const only = missing.length === 1 ? missing[0] : undefined;
      if (top.length && only && typeof only === "object") {
        const stage = only as { items?: unknown[]; kind?: string };
        stage.items = top;
        stage.kind = "fanout";
      }
      delete o.items;
    }
  }
  // Recovery (R-DF-04b): the scenario names the fan-out targets in top-level `input` ("fan out over a, b and c")
  // and weak models never turn them into `items`. When the single fanout stage has no items of its own, split
  // `input` on newlines/commas; when several fanout stages lack items the intent is ambiguous — leave it alone.
  {
    const text = typeof o.input === "string" ? o.input.trim() : "";
    if (text && Array.isArray(o.stages)) {
      const parts = text.split(/[\n,]/).map((p) => p.trim()).filter(Boolean);
      const hungry = o.stages.filter((s: unknown) => {
        if (!s || typeof s !== "object") return false;
        const st = s as { kind?: unknown; items?: unknown };
        const has = Array.isArray(st.items) && st.items.length > 0;
        return st.kind === "fanout" && !has;
      });
      if (parts.length && hungry.length === 1) {
        const stage = hungry[0] as { items?: unknown[]; kind?: string };
        stage.items = parts;
        stage.kind = "fanout";
        delete o.input;
      }
    }
  }
  // Recovery (R-DF-04c): CI run 50963328087 showed an intent-vs-action disconnect — the model wrote
  // "I omitted the items array — adding it now" yet generated the identical call without items again.
  // The fan-out targets were present in the SAME call's prose (the reduce stage's template listed them).
  // When exactly one fanout stage lacks items, collect repo file paths from every string in the call and
  // fill them in; code paths (.ts/.tsx/.js/.mjs/.cjs/.json) win over docs when >=2 code paths exist, so
  // output-doc mentions (docs/PROPOSAL-next.md) do not become fan-out targets. Placeholders (src/path/file.ts)
  // and single-char basenames (a.ts) are filtered. Ambiguity (2+ hungry stages) -> no-op.
  {
    const hungry = Array.isArray(o.stages)
      ? o.stages.filter((s: unknown) => {
          if (!s || typeof s !== "object") return false;
          const st = s as { kind?: unknown; items?: unknown };
          const has = Array.isArray(st.items) && st.items.length > 0;
          return st.kind === "fanout" && !has;
        })
      : [];
    if (hungry.length === 1) {
      const strings: string[] = [];
      const walk = (v: unknown): void => {
        if (typeof v === "string") strings.push(v);
        else if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === "object") Object.values(v).forEach(walk);
      };
      walk(o);
      const found = new Set<string>();
      const PATH_RE = /(?:[\w.-]+\/)+[\w.-]+\.(?:ts|tsx|js|mjs|cjs|json|md)\b/g;
      for (const s of strings) {
        for (const m of s.matchAll(PATH_RE)) {
          const p = m[0];
          const segs = p.split("/");
          if (segs.some((seg) => ["path", "your", "example", "xxx"].includes(seg.toLowerCase()))) continue;
          if (/^[\w]\.\w+$/.test(segs[segs.length - 1])) continue; // a.ts-style placeholders
          found.add(p);
        }
      }
      const all = [...found];
      const code = all.filter((p) => /\.(ts|tsx|js|mjs|cjs|json)$/i.test(p));
      const list = (code.length >= 2 ? code : all).slice(0, 200);
      if (list.length >= 2) {
        const stage = hungry[0] as { items?: unknown[]; kind?: string };
        stage.items = list;
        stage.kind = "fanout";
      }
    }
  }
  return o;
}

/** child tools — one normaliser per tool, because "text"/"message" is canonical in one and an alias in another. */
export function prepareMessageArgs(raw: unknown): unknown {
  const o = begin(raw);
  if (!o) return raw;
  alias(o, "to", ["recipient", "teammate"]);
  alias(o, "text", ["message", "content", "body"]);
  coerce(o, ["replyTo"], asString);
  return o;
}

export function prepareAskArgs(raw: unknown): unknown {
  const o = begin(raw);
  if (!o) return raw;
  alias(o, "to", ["recipient", "teammate"]);
  alias(o, "question", ["text", "message", "content"]);
  coerce(o, ["waitSec"], asNumber);
  return o;
}

export function prepareDecideArgs(raw: unknown): unknown {
  const o = begin(raw);
  if (!o) return raw;
  alias(o, "decision", ["text", "message", "content"]);
  coerce(o, ["notify"], asStringArray);
  return o;
}

export function prepareTaskRequestArgs(raw: unknown): unknown {
  const o = begin(raw);
  if (!o) return raw;
  alias(o, "subject", ["title"]);
  alias(o, "description", ["task", "details", "instructions"]);
  coerce(o, ["deps", "files"], asStringArray);
  coerce(o, ["plan"], asBool);
  return o;
}
