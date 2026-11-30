import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  commitAll,
  createScratchWorktree,
  createWorktree,
  checkoutOurs,
  checkoutTheirs,
  commitResolution,
  git,
  isClean,
  listUnmerged,
  markResolved,
  mergeBranchesInto,
  mergeIntoCurrent,
  removeWorktree,
  repoRoot,
  resolveWithOurs,
  resolveWithTheirs,
  branchExists,
  safeDeleteBranch,
  headSha,
} from "../src/core/git.ts";
import { runMergeQueue } from "../src/core/merge-queue.ts";

function repo(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-git-"));
  const run = (...a: string[]) => execFileSync("git", a, { cwd: d, stdio: "pipe" });
  run("init", "-q", "-b", "main");
  run("config", "user.email", "t@t");
  run("config", "user.name", "t");
  fs.writeFileSync(path.join(d, "README.md"), "base\n");
  run("add", "-A");
  run("commit", "-qm", "init");
  return d;
}

describe("git worktree flow", () => {
  it("isolates work, chains dependencies, and merges on request", async () => {
    const root = repo();
    expect(await repoRoot(root)).toBeTruthy();

    // task 1 in its own worktree
    const w1 = await createWorktree(root, "t-1", "swarm/t/1");
    fs.writeFileSync(path.join(w1.path, "a.txt"), "from task 1\n");
    expect(await commitAll(w1.path, "task 1")).toBe(true);
    await removeWorktree(root, w1.path);
    expect(fs.existsSync(path.join(root, "a.txt"))).toBe(false); // main untouched

    // task 2 depends on 1: must see a.txt
    const w2 = await createWorktree(root, "t-2", "swarm/t/2");
    expect((await mergeBranchesInto(w2.path, ["swarm/t/1"])).ok).toBe(true);
    expect(fs.readFileSync(path.join(w2.path, "a.txt"), "utf-8")).toContain("task 1");
    fs.writeFileSync(path.join(w2.path, "b.txt"), "from task 2\n");
    await commitAll(w2.path, "task 2");
    await removeWorktree(root, w2.path);

    // human merge gate
    const out = await mergeIntoCurrent(root, ["swarm/t/1", "swarm/t/2"]);
    expect(out.every((o) => o.ok)).toBe(true);
    expect(fs.existsSync(path.join(root, "b.txt"))).toBe(true);
    expect(await isClean(root)).toBe(true);
  });

  it("reports a conflict and aborts cleanly", async () => {
    const root = repo();
    const a = await createWorktree(root, "c-1", "swarm/c/1");
    const b = await createWorktree(root, "c-2", "swarm/c/2");
    fs.writeFileSync(path.join(a.path, "README.md"), "A\n");
    fs.writeFileSync(path.join(b.path, "README.md"), "B\n");
    await commitAll(a.path, "a");
    await commitAll(b.path, "b");
    await removeWorktree(root, a.path);
    await removeWorktree(root, b.path);
    const out = await mergeIntoCurrent(root, ["swarm/c/1", "swarm/c/2"]);
    expect(out[0]?.ok).toBe(true);
    expect(out[1]?.ok).toBe(false);
    expect((await git(root, ["status", "--porcelain"])).stdout.trim()).toBe(""); // merge aborted, tree clean
  });

  it("excludes swarm state from git status", async () => {
    const root = repo();
    const w = await createWorktree(root, "x-1", "swarm/x/1");
    expect(await isClean(root)).toBe(true);
    await removeWorktree(root, w.path);
  });
});

describe("conflict resolution helpers", () => {
  /** Two branches that each change `conflict.txt` differently, then a scratch worktree where merging both conflicts. */
  async function conflictedScratch(root: string): Promise<string> {
    const a = await createWorktree(root, "cx-a", "swarm/cx/a");
    fs.writeFileSync(path.join(a.path, "conflict.txt"), "A side\n");
    fs.writeFileSync(path.join(a.path, "only-a.txt"), "a\n");
    await commitAll(a.path, "a");
    await removeWorktree(root, a.path);

    const b = await createWorktree(root, "cx-b", "swarm/cx/b");
    fs.writeFileSync(path.join(b.path, "conflict.txt"), "B side\n");
    fs.writeFileSync(path.join(b.path, "only-b.txt"), "b\n");
    await commitAll(b.path, "b");
    await removeWorktree(root, b.path);

    const wt = await createScratchWorktree(root, "cx-resolve");
    await git(wt.path, ["merge", "--no-edit", "swarm/cx/a"]); // fast-forwards
    const r = await git(wt.path, ["merge", "--no-edit", "swarm/cx/b"]); // conflicts
    expect(r.code).not.toBe(0);
    return wt.path;
  }

  it("createScratchWorktree uses branch swarm/resolve/<name>", async () => {
    const root = repo();
    const wt = await createScratchWorktree(root, "scratch-1");
    expect(wt.branch).toBe("swarm/resolve/scratch-1");
    expect(await branchExists(root, "swarm/resolve/scratch-1")).toBe(true);
    await removeWorktree(root, wt.path);
  }, 30000);

  it("listUnmerged reports conflicted files and resolveWithOurs resolves them", async () => {
    const root = repo();
    const wtPath = await conflictedScratch(root);

    const unmerged = await listUnmerged(wtPath);
    expect(unmerged).toContain("conflict.txt");

    await resolveWithOurs(wtPath, unmerged);
    expect(fs.readFileSync(path.join(wtPath, "conflict.txt"), "utf-8")).toBe("A side\n");
    expect(await listUnmerged(wtPath)).toEqual([]);
    expect(await commitResolution(wtPath, "resolve with ours")).toBe(true);
    // nothing left to commit
    expect(await commitResolution(wtPath, "again")).toBe(false);

    await removeWorktree(root, wtPath);
  }, 30000);

  it("checkoutTheirs + markResolved resolve a single file", async () => {
    const root = repo();
    const wtPath = await conflictedScratch(root);

    await checkoutTheirs(wtPath, "conflict.txt");
    expect(fs.readFileSync(path.join(wtPath, "conflict.txt"), "utf-8")).toBe("B side\n");
    await markResolved(wtPath, ["conflict.txt"]);
    expect(await listUnmerged(wtPath)).toEqual([]);
    expect(await commitResolution(wtPath, "resolve with theirs")).toBe(true);

    await removeWorktree(root, wtPath);
  }, 30000);

  it("resolveWithTheirs checks out theirs, stages, and commits", async () => {
    const root = repo();
    const wtPath = await conflictedScratch(root);

    await resolveWithTheirs(wtPath, await listUnmerged(wtPath));
    expect(fs.readFileSync(path.join(wtPath, "conflict.txt"), "utf-8")).toBe("B side\n");
    expect(await listUnmerged(wtPath)).toEqual([]);
    expect(await commitResolution(wtPath, "resolve with theirs")).toBe(true);

    await removeWorktree(root, wtPath);
  }, 30000);

  it("listUnmerged is empty on a clean worktree", async () => {
    const root = repo();
    const wt = await createScratchWorktree(root, "clean-1");
    expect(await listUnmerged(wt.path)).toEqual([]);
    await removeWorktree(root, wt.path);
  }, 30000);
});

describe("merge queue (F-1: no merge work is silently discarded)", () => {
  const LINES = Array.from({ length: 8 }, (_, i) => `line${i + 1}`).join("\n") + "\n";

  function branchFile(wt: string, content: string): void {
    fs.writeFileSync(path.join(wt, "f.txt"), content);
  }

  it("Lampiran D: a conflict stops the queue with the user branch untouched and no changes lost", async () => {
    const root = repo();
    fs.writeFileSync(path.join(root, "f.txt"), LINES);
    await git(root, ["add", "-A"]);
    await git(root, ["commit", "-qm", "base"]);
    // t1 edits line 1 (non-conflicting) and line 5 (conflicting with t2).
    const t1 = await createWorktree(root, "d-1", "swarm/d/1");
    branchFile(t1.path, "T1-edit-top\nline2\nline3\nline4\nT1-CONFLICT\nline6\nline7\nline8\n");
    await commitAll(t1.path, "t1");
    await removeWorktree(root, t1.path);
    // t2 edits line 5 (conflicting) and line 8 (non-conflicting).
    const t2 = await createWorktree(root, "d-2", "swarm/d/2");
    branchFile(t2.path, "line1\nline2\nline3\nline4\nT2-CONFLICT\nline6\nline7\nT2-edit-bottom\n");
    await commitAll(t2.path, "t2");
    await removeWorktree(root, t2.path);

    const before = await headSha(root);
    const integration = await createWorktree(root, "mq-d", "swarm/d/integration");
    const q = await runMergeQueue({
      wtPath: integration.path,
      entries: [
        { taskId: "1", branch: "swarm/d/1" },
        { taskId: "2", branch: "swarm/d/2" },
      ],
      gates: [],
      mergePolicy: "stop",
    });
    await removeWorktree(root, integration.path);

    expect(q.outcomes[0]?.status).toBe("merged");
    expect(q.outcomes[1]?.status).toBe("conflict");
    // The user's branch is untouched (atomic): same commit, clean tree.
    expect(await headSha(root)).toBe(before);
    expect((await git(root, ["status", "--porcelain"])).stdout.trim()).toBe("");
    // The integration branch holds t1's NON-conflicting change — the old `--theirs` path lost it.
    const f = await git(root, ["show", "swarm/d/integration:f.txt"]);
    expect(f.stdout).toContain("T1-edit-top");
    expect(f.stdout).not.toContain("T2-CONFLICT");
  }, 30_000);

  it("rolls back and rejects a branch whose gate fails, leaving the user branch untouched", async () => {
    const root = repo();
    const t1 = await createWorktree(root, "g-1", "swarm/g/1");
    fs.writeFileSync(path.join(t1.path, "ok.txt"), "fine\n");
    await commitAll(t1.path, "ok");
    await removeWorktree(root, t1.path);
    const t2 = await createWorktree(root, "g-2", "swarm/g/2");
    fs.writeFileSync(path.join(t2.path, "bad.txt"), "broken\n");
    await commitAll(t2.path, "bad");
    await removeWorktree(root, t2.path);

    const before = await headSha(root);
    const integration = await createWorktree(root, "mq-g", "swarm/g/integration");
    const q = await runMergeQueue({
      wtPath: integration.path,
      entries: [
        { taskId: "1", branch: "swarm/g/1" },
        { taskId: "2", branch: "swarm/g/2" },
      ],
      gates: [`! test -f bad.txt`],
      mergePolicy: "stop",
    });
    await removeWorktree(root, integration.path);

    expect(q.outcomes[0]?.status).toBe("merged");
    expect(q.outcomes[1]?.status).toBe("rejected(gate)");
    expect(q.outcomes[1]?.note).toContain("bad.txt");
    expect(await headSha(root)).toBe(before); // user branch untouched
    expect(await headSha(root)).toBe(before);
    // Integration rolled back to just t1: ok.txt in, bad.txt out.
    const f = await git(root, ["show", "swarm/g/integration:ok.txt"]);
    expect(f.stdout).toContain("fine");
    const bad = await git(root, ["show", "swarm/g/integration:bad.txt"]);
    expect(bad.code).not.toBe(0);
  }, 30_000);

  it("fast-forwards after a clean queue and reports branches that made no changes as skipped", async () => {
    const root = repo();
    const t1 = await createWorktree(root, "s-1", "swarm/s/1");
    fs.writeFileSync(path.join(t1.path, "a.txt"), "a\n");
    await commitAll(t1.path, "a");
    await removeWorktree(root, t1.path);
    const s2 = await createWorktree(root, "s-2", "swarm/s/2"); // task with no changes: branch removed below
    await removeWorktree(root, s2.path);
    await git(root, ["branch", "-D", "swarm/s/2"]);
    const before = await headSha(root);
    const integration = await createWorktree(root, "mq-s", "swarm/s/integration");
    const q = await runMergeQueue({
      wtPath: integration.path,
      entries: [
        { taskId: "1", branch: "swarm/s/1" },
        { taskId: "2", branch: "swarm/s/2" },
      ],
      gates: [],
      mergePolicy: "stop",
    });
    // Update the user's branch exactly like mergeTeam does.
    await git(root, ["merge", "--ff-only", integration.branch]);
    await removeWorktree(root, integration.path);
    await git(root, ["branch", "-D", "swarm/s/integration"]);

    expect(q.outcomes[0]?.status).toBe("merged");
    expect(q.outcomes[1]?.status).toBe("skipped");
    expect(q.outcomes[1]?.note).toContain("no branch");
    expect(await headSha(root)).not.toBe(before);
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf-8")).toContain("a");
  }, 30_000);
});

describe("safeDeleteBranch (F-9)", () => {
  it("deletes a fully-merged branch but renames unmerged work aside instead of destroying it", async () => {
    const root = repo();
    const w = await createWorktree(root, "f-1", "swarm/f/1");
    fs.writeFileSync(path.join(w.path, "x.txt"), "precious\n");
    await commitAll(w.path, "precious");
    await removeWorktree(root, w.path);

    expect(await safeDeleteBranch(root, "swarm/f/1", (await headSha(root)) ?? "HEAD")).toBe("renamed");
    const orphans = (await git(root, ["branch", "--list", "swarm/f/1.orphan-*"])).stdout.trim();
    expect(orphans).toContain("orphan-");
    const x = await git(root, ["show", `${orphans.split("\n")[0]?.trim()}:x.txt`]);
    expect(x.stdout).toContain("precious"); // work survived
    expect(await branchExists(root, "swarm/f/1")).toBe(false);

    // A branch already contained in HEAD is deleted outright.
    await git(root, ["branch", "merged-b", "HEAD"]);
    expect(await safeDeleteBranch(root, "merged-b", (await headSha(root)) ?? "HEAD")).toBe("deleted");
  }, 30_000);
});
