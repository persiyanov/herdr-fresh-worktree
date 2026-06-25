#!/usr/bin/env node
// herdr "worktree.created" hook: move a freshly created worktree onto origin's
// latest default branch, and leave any worktree that holds work or identity
// untouched.
//
// Contract: ./specs/worktree-fresh.md
// Input:    HERDR_PLUGIN_EVENT_JSON — herdr's EventEnvelope; the new worktree
//           is at data.worktree = { path, branch, ... }.
// Exit:     0 on every decision (reset done, or a guard left the worktree
//           alone); non-zero only when git cannot run or the event is unusable.

import { spawnSync } from "node:child_process";

const TAG = "[worktree-fresh]";

function log(msg) {
  process.stdout.write(`${TAG} ${msg}\n`);
}

function skip(why) {
  log(`skip: ${why}`);
  process.exit(0);
}

function die(why) {
  process.stderr.write(`${TAG} error: ${why}\n`);
  process.exit(1);
}

// Run git in `repo`. A non-zero exit is a normal answer (ok:false); only git
// failing to run at all is fatal.
function git(repo, ...args) {
  const r = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error || r.status === null) {
    die(`git ${args[0]} could not run: ${r.error?.message ?? "killed by signal"}`);
  }
  return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr.trim() };
}

function newWorktree() {
  const raw = process.env.HERDR_PLUGIN_EVENT_JSON;
  if (!raw) die("HERDR_PLUGIN_EVENT_JSON is not set");
  let wt;
  try {
    wt = JSON.parse(raw).data.worktree;
  } catch (e) {
    die(`HERDR_PLUGIN_EVENT_JSON is not the expected event shape: ${e.message}`);
  }
  if (!wt || typeof wt.path !== "string" || !wt.path) die("event has no worktree.path");
  return wt;
}

function main() {
  const { path: repo, branch } = newWorktree();

  // Eligible only if the branch is freshly created and has no identity of its
  // own. These checks are local and cheap, so a worktree that will be left
  // alone never reaches the network.
  if (!branch) skip("detached worktree, no branch to move");
  if (git(repo, "rev-parse", "--verify", "--quiet", `${branch}@{upstream}`).ok) {
    skip(`${branch} tracks an upstream`);
  }
  if (git(repo, "show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`).ok) {
    skip(`origin/${branch} already exists`);
  }

  // The branch's start commit must live on another local branch, so moving the
  // branch off it loses nothing. Only refs/heads counts: remote-tracking refs
  // can be pruned, and a worktree deliberately based on a remote ref or tag is
  // meant to stay on that base.
  const head = git(repo, "rev-parse", "HEAD").out;
  const containing = git(repo, "for-each-ref", "--format=%(refname)", "--contains", head, "refs/heads").out;
  const onAnotherBranch = containing.split(/\r?\n/).some((ref) => ref && ref !== `refs/heads/${branch}`);
  if (!onAnotherBranch) skip("branch holds commits found on no other branch");

  // Fetch origin's live default tip into the per-worktree FETCH_HEAD (no shared
  // ref is written, so concurrent worktree creation never contends).
  if (!git(repo, "fetch", "origin", "HEAD").ok) skip("could not fetch origin (offline or no remote)");

  // Re-check cleanliness immediately before the reset: the fetch is the only
  // slow step, so anything written to the worktree during it is caught here
  // rather than clobbered.
  if (git(repo, "status", "--porcelain").out) skip("worktree has uncommitted changes");

  const target = git(repo, "rev-parse", "FETCH_HEAD").out;
  const reset = git(repo, "reset", "--hard", "FETCH_HEAD");
  if (!reset.ok) die(`reset --hard FETCH_HEAD failed: ${reset.err}`);
  log(`reset ${branch} -> ${target.slice(0, 12)} (latest origin default)`);
}

main();
