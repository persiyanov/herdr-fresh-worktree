import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const INDEX = join(dirname(fileURLToPath(import.meta.url)), "..", "index.mjs");

function git(cwd, ...args) {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.stderr}`);
  return r.stdout.trim();
}

// Set a committer identity so tests never depend on the host's global git
// config (clean CI runners have none).
function identify(dir) {
  git(dir, "config", "user.email", "t@example.invalid");
  git(dir, "config", "user.name", "Test");
}

function gitInit(dir, branch) {
  git(dir, "init", "-b", branch, "-q");
  identify(dir);
}

function commit(repo, name) {
  writeFileSync(join(repo, name), `${name}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", name);
  return git(repo, "rev-parse", "HEAD");
}

const head = (repo) => git(repo, "rev-parse", "HEAD");

const event = (path, branch) =>
  JSON.stringify({
    event: "worktree.created",
    data: { type: "worktree_created", workspace: { id: "ws", label: "t" }, worktree: { path, branch } },
  });

function run(path, branch, envOverride) {
  const env = envOverride ?? { ...process.env, HERDR_PLUGIN_EVENT_JSON: event(path, branch) };
  return spawnSync("node", [INDEX], { encoding: "utf8", env });
}

function runAsync(path, branch) {
  return new Promise((resolve) => {
    const child = spawn("node", [INDEX], {
      env: { ...process.env, HERDR_PLUGIN_EVENT_JSON: event(path, branch) },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", (e) => resolve({ status: 1, stdout: `spawn error: ${e.message}` }));
    child.on("close", (status) => resolve({ status, stdout: out }));
  });
}

// upstream (default branch `def`, HEAD -> def) at c1, a clone, then upstream
// advanced to c2 so the clone is stale. Cleanup is registered before any git
// work so a mid-setup throw never leaks the temp dir.
function scaffold(t, def = "main") {
  const root = mkdtempSync(join(tmpdir(), "wtf-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const upstream = join(root, "upstream");
  mkdirSync(upstream);
  gitInit(upstream, def);
  const c1 = commit(upstream, "c1");
  const local = join(root, "local");
  git(root, "clone", "-q", upstream, local);
  identify(local);
  const c2 = commit(upstream, "c2");
  return { root, upstream, local, def, c1, c2 };
}

test("new branch off a stale default -> reset to latest origin default", (t) => {
  const s = scaffold(t);
  const wt = join(s.root, "wt");
  git(s.local, "worktree", "add", "-q", "-b", "feature-new", wt, s.def);

  const r = run(wt, "feature-new");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(head(wt), s.c2, "worktree freshened to latest origin default");
  assert.equal(git(s.local, "rev-parse", s.def), s.c1, "local default untouched");
});

test("new branch cut from a feature branch -> reset, feature keeps its commits", (t) => {
  const s = scaffold(t);
  const fwt = join(s.root, "feat");
  git(s.local, "worktree", "add", "-q", "-b", "feature", fwt, s.def);
  const f = commit(fwt, "f1");

  const wt = join(s.root, "wt");
  git(s.local, "worktree", "add", "-q", "-b", "newwork", wt, "feature");
  const r = run(wt, "newwork");

  assert.equal(r.status, 0, r.stderr);
  assert.equal(head(wt), s.c2, "new worktree freshened to latest origin default");
  assert.equal(git(s.local, "rev-parse", "feature"), f, "feature branch preserved");
});

test("tracking branch -> left untouched (upstream guard, isolated)", (t) => {
  const s = scaffold(t);
  // A branch that tracks origin/main but has no origin/<name> of its own, so
  // only the upstream guard can catch it.
  git(s.local, "branch", "tracky", s.def);
  git(s.local, "branch", "--set-upstream-to=origin/main", "tracky");
  const wt = join(s.root, "wt");
  git(s.local, "worktree", "add", "-q", wt, "tracky");

  const r = run(wt, "tracky");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("tracks an upstream"), r.stdout);
  assert.equal(head(wt), s.c1, "tracking branch left alone");
});

test("untracked branch whose name matches a remote branch -> left untouched (remote-name guard)", (t) => {
  const s = scaffold(t);
  const ufeat = join(s.root, "ufeat");
  git(s.upstream, "worktree", "add", "-q", "-b", "shared", ufeat, s.def);
  const f = commit(ufeat, "uf1");
  git(s.local, "fetch", "-q", "origin");
  git(s.local, "branch", "--no-track", "shared", "origin/shared");

  const wt = join(s.root, "wt");
  git(s.local, "worktree", "add", "-q", wt, "shared");
  const r = run(wt, "shared");

  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("origin/shared already exists"), r.stdout);
  assert.equal(head(wt), f, "branch matching a remote name left alone");
});

test("branch based on a remote ref with no local copy -> left untouched (reachability scans refs/heads only)", (t) => {
  const s = scaffold(t);
  const rdir = join(s.root, "rdir");
  git(s.upstream, "worktree", "add", "-q", "-b", "rel", rdir, s.def);
  const r0 = commit(rdir, "r1"); // rel diverges from the default
  git(s.local, "fetch", "-q", "origin");
  git(s.local, "branch", "--no-track", "basedonrel", "origin/rel"); // local, no upstream

  const wt = join(s.root, "wt");
  git(s.local, "worktree", "add", "-q", wt, "basedonrel");
  const r = run(wt, "basedonrel");

  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("no other branch"), r.stdout);
  assert.equal(head(wt), r0, "left on its remote-ref base, not reset to default");
});

test("local-only branch with unique commits -> left untouched (no data loss)", (t) => {
  const s = scaffold(t);
  const wwt = join(s.root, "wipwt");
  git(s.local, "worktree", "add", "-q", "-b", "wip", wwt, s.def);
  const u = commit(wwt, "u1");
  git(s.local, "worktree", "remove", wwt);

  const wt = join(s.root, "wt");
  git(s.local, "worktree", "add", "-q", wt, "wip");
  const r = run(wt, "wip");

  assert.equal(r.status, 0, r.stderr);
  assert.equal(head(wt), u, "unique committed work preserved");
});

test("dirty working tree -> left untouched", (t) => {
  const s = scaffold(t);
  const wt = join(s.root, "wt");
  git(s.local, "worktree", "add", "-q", "-b", "feature-new", wt, s.def);
  writeFileSync(join(wt, "dirty.txt"), "x\n");

  const r = run(wt, "feature-new");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("uncommitted changes"), r.stdout);
  assert.equal(head(wt), s.c1, "uncommitted changes preserved, no reset");
});

test("default branch named master -> freshened (no branch-name assumption)", (t) => {
  const s = scaffold(t, "master");
  const wt = join(s.root, "wt");
  git(s.local, "worktree", "add", "-q", "-b", "feature-new", wt, "master");

  const r = run(wt, "feature-new");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(head(wt), s.c2, "fetch origin HEAD handles any default name");
});

test("no remote -> left untouched, exit 0", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wtf-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(repo);
  gitInit(repo, "main");
  const c1 = commit(repo, "c1");
  const wt = join(root, "wt");
  git(repo, "worktree", "add", "-q", "-b", "feature-new", wt, "main");

  const r = run(wt, "feature-new");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("could not fetch"), r.stdout);
  assert.equal(head(wt), c1, "nothing fetched or reset");
});

test("second run is a no-op via skip (idempotent)", (t) => {
  const s = scaffold(t);
  const wt = join(s.root, "wt");
  git(s.local, "worktree", "add", "-q", "-b", "feature-new", wt, s.def);

  const r1 = run(wt, "feature-new");
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(head(wt), s.c2);

  const r2 = run(wt, "feature-new");
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(r2.stdout.includes("skip:"), "second run takes a skip path, not a re-reset");
  assert.equal(head(wt), s.c2, "still on the same tip");
});

test("concurrent worktree creation -> all freshened, no lock contention", async (t) => {
  const s = scaffold(t);
  const wts = [1, 2, 3, 4].map((n) => {
    const p = join(s.root, `wt${n}`);
    git(s.local, "worktree", "add", "-q", "-b", `w${n}`, p, s.def);
    return { p, b: `w${n}` };
  });

  const results = await Promise.all(wts.map((w) => runAsync(w.p, w.b)));
  for (const [i, r] of results.entries()) {
    assert.equal(r.status, 0, `worktree ${i + 1}: ${r.stdout}`);
    assert.equal(head(wts[i].p), s.c2, `worktree ${i + 1} freshened`);
  }
});

test("unusable event -> exit 1 (internal error)", () => {
  const base = { ...process.env };
  delete base.HERDR_PLUGIN_EVENT_JSON;
  assert.equal(run(null, null, base).status, 1, "missing env var");

  assert.equal(
    run(null, null, { ...process.env, HERDR_PLUGIN_EVENT_JSON: "{not json" }).status,
    1,
    "malformed JSON",
  );

  const noPath = JSON.stringify({ data: { worktree: { branch: "x" } } });
  assert.equal(
    run(null, null, { ...process.env, HERDR_PLUGIN_EVENT_JSON: noPath }).status,
    1,
    "missing worktree.path",
  );
});
