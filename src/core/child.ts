import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const DEPTH_ENV = "PI_SWARM_DEPTH";
export const TEAM_DIR_ENV = "PI_SWARM_TEAM_DIR";
export const MATE_ENV = "PI_SWARM_MATE";
/** Max delegate nesting depth passed to children (delegate-only nesting; default 2). */
export const DELEGATE_MAX_DEPTH_ENV = "PI_SWARM_DELEGATE_MAX_DEPTH";
/** Test/advanced override: path to an alternative pi executable or .js/.mjs script. */
export const BIN_ENV = "PI_SWARM_PI_BIN";

export interface ChildSpec {
  cwd: string;
  systemPrompt?: string;
  model?: string;
  thinking?: string;
  tools?: string[];
  depth: number;
  /** Extension file children must load (team children need the messaging tools). */
  extPath?: string;
  env?: Record<string, string>;
  /** RT-16: which of the lead's env vars workers may inherit (default: safe subset only). */
  envFilter?: EnvFilter;
  /** When set, the child pi persists its session under this directory (ROADMAP #3). */
  sessionDir?: string;
  /** Concrete pi session file to resume (delegate resumeFrom); takes precedence over sessionDir. */
  sessionFile?: string;
  /** Interactive (tui) children only: trust project-local resources without asking. */
  approve?: boolean;
}

/** workerEnv config: allow/deny lists of env var names; a trailing `*` makes a prefix glob. */
export interface EnvFilter {
  allow?: string[];
  deny?: string[];
}

/**
 * RT-16: the default child environment is an ALLOWLIST, not a copy of the lead's env.
 * Workers must not inherit unrelated secrets (deploy tokens, DB passwords, ...).
 * Provider credentials are still passed when they are env-based (`*_API_KEY`) because the
 * worker needs them to call its model; pi's primary auth (auth.json) is file-based anyway.
 */
const SAFE_ENV_NAMES = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "COLORTERM", "NO_COLOR", "CLICOLOR", "FORCE_COLOR",
  "PAGER", "EDITOR", "VISUAL", "HOSTNAME", "SHLVL", "PWD", "OLDPWD", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_TERMINAL_PROMPT",
]);
/** Provider keys are needed by the worker's model calls: `OPENAI_API_KEY`, `API_KEY`, ... */
const API_KEY_RE = /(^|_)API_KEY$/i;

function envPattern(p: string): RegExp {
  return new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
}

/** True when `name` may be inherited by a child under the default rules + filter. Pure, unit-tested. */
export function envAllowed(name: string, filter?: EnvFilter): boolean {
  if ((filter?.deny ?? []).some((p) => envPattern(p).test(name))) return false;
  if (SAFE_ENV_NAMES.has(name)) return true;
  if (name.startsWith("PI_") || name.startsWith("LC_")) return true; // pi's own namespace + locale
  if (API_KEY_RE.test(name)) return true; // provider credentials
  return (filter?.allow ?? []).some((p) => envPattern(p).test(name));
}

/** Build the child process env: filtered lead env + explicitly provided control vars + depth. */
export function buildChildEnv(explicit: Record<string, string> | undefined, filter: EnvFilter | undefined, depth: number): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && envAllowed(k, filter)) out[k] = v;
  }
  // Explicit vars (swarm control channel: PI_SWARM_TEAM_DIR, PI_SWARM_CTL_DIR, test hooks) always win.
  Object.assign(out, explicit ?? {}, { [DEPTH_ENV]: String(depth + 1) });
  return out;
}

/** Locate the running pi so children use the same binary/version. Pattern from pi's official subagent example. */
export function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const override = process.env[BIN_ENV];
  if (override) {
    return /\.(mjs|cjs|js)$/.test(override) ? { command: process.execPath, args: [override, ...args] } : { command: override, args };
  }
  const script = process.argv[1];
  const isBunVirtual =
    script !== undefined && (script.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(script));
  if (script && !isBunVirtual && fs.existsSync(script)) return { command: process.execPath, args: [script, ...args] };
  const exec = path.basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(exec)) return { command: process.execPath, args };
  return { command: "pi", args };
}

export interface PreparedChild {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cleanup: () => Promise<void>;
}

/** Build the command line for a child pi. `json` = one-shot print mode; `rpc` = long-lived, steerable. */
export async function prepareChild(mode: "json" | "rpc" | "tui", spec: ChildSpec, task?: string): Promise<PreparedChild> {
  // "tui" = no --mode flag: a real interactive pi that needs a terminal (a tmux window).
  const args = mode === "json" ? ["--mode", "json", "-p"] : mode === "rpc" ? ["--mode", "rpc"] : [];
  if (mode === "tui") args.push(spec.approve ? "--approve" : "--no-approve");
  if (spec.sessionFile) {
    args.push("--session", spec.sessionFile);
  } else if (spec.sessionDir) {
    args.push("--session-dir", spec.sessionDir);
  } else {
    args.push("--no-session");
  }
  if (spec.model) args.push("--model", spec.model);
  if (spec.thinking) args.push("--thinking", spec.thinking);
  if (spec.tools?.length) args.push("--tools", spec.tools.join(","));
  else if (spec.tools) args.push("--no-tools");
  if (spec.extPath) args.push("-e", spec.extPath);

  let tmpDir: string | undefined;
  if (spec.systemPrompt?.trim()) {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-swarm-"));
    const file = path.join(tmpDir, "system.md");
    await fs.promises.writeFile(file, spec.systemPrompt, { encoding: "utf-8", mode: 0o600 });
    args.push("--append-system-prompt", file);
  }
  if (mode === "json" || (mode === "tui" && task !== undefined)) {
    const t = task ?? "";
    args.push(`Task: ${t.length > 60_000 ? `${t.slice(0, 60_000)}\n…[task truncated]` : t}`);
  }
  const inv = getPiInvocation(args);
  return {
    command: inv.command,
    args: inv.args,
    env: buildChildEnv(spec.env, spec.envFilter, spec.depth),
    cleanup: async () => {
      if (tmpDir) await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
