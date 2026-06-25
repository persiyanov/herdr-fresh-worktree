---
Status: Current
Created: 2026-06-25
Last edited: 2026-06-25
---

# worktree-fresh

A herdr plugin that moves a freshly created worktree onto `origin`'s latest default branch — so new worktrees start from current `main` instead of a stale local base — while never disturbing a worktree that already holds work or identity.

## Overview

The plugin is a directory with a `herdr-plugin.toml` manifest and one zero-dependency Node script. It declares a single `worktree.created` event hook; herdr runs the script after every worktree it creates.

```toml
# herdr-plugin.toml
id = "persiyanov.worktree-fresh"
name = "Fresh Worktree"
version = "0.1.0"
min_herdr_version = "0.7.0"
description = "Reset a newly created worktree to the latest origin default branch."
platforms = ["linux", "macos", "windows"]

[[events]]
on = "worktree.created"
command = ["node", "index.mjs"]
```

herdr runs the command with cwd at the plugin's own directory and passes the event as `HERDR_PLUGIN_EVENT_JSON` — the serialized `EventEnvelope`, with the payload nested under `data`. The script reads the new worktree from `data.worktree` and operates on it via `git -C <path>`; it never relies on its own cwd being the worktree.

```jsonc
// HERDR_PLUGIN_EVENT_JSON (worktree.created)
{
  "event": "worktree.created",
  "data": {
    "type": "worktree_created",
    "workspace": { "id": "ws_3f", "label": "herdr" },
    "worktree": {
      "path": "/Users/me/.herdr/worktrees/herdr/worktree-brave-river-1a2b",
      "branch": "worktree/brave-river-1a2b"
    }
  }
}
```

The script reads two fields from `data.worktree`:

| Field    | Use                                                  |
| -------- | ---------------------------------------------------- |
| `path`   | The repo to act on, via `git -C <path>`.             |
| `branch` | The branch the worktree checked out; absent ⇒ detached, skip. |

## Behavior

The plugin freshens a worktree only when **all** of these hold; otherwise it leaves the worktree exactly as herdr created it and logs the reason.

| # | Guard | Protects against |
| - | ----- | ---------------- |
| 1 | `data.worktree.branch` is set | acting on a detached worktree |
| 2 | the branch has no upstream (`<branch>@{upstream}` does not resolve) | clobbering a tracking branch |
| 3 | no `refs/remotes/origin/<branch>` exists | clobbering a checkout of a remote branch |
| 4 | the branch's HEAD commit is reachable from another local branch (`refs/heads`) | discarding committed work, or a deliberately remote-/tag-based base |
| 5 | `git status --porcelain` is empty | discarding uncommitted changes |

Guards 1–4 are local and cheap, so a worktree that will be left alone never reaches the network. When they pass, the script fetches origin's live default tip and moves the branch onto it:

```
git -C <path> fetch origin HEAD      # writes per-worktree FETCH_HEAD only
git -C <path> status --porcelain     # guard 5, re-checked here (see below)
git -C <path> reset --hard FETCH_HEAD
```

Fetching `origin HEAD` resolves the remote's *current* default branch over the network and lands its tip in `FETCH_HEAD`. The plugin never needs the default branch's name, never reads or repairs local `origin/HEAD`, and never writes a shared remote-tracking ref — so a renamed remote default, an unusual fetch refspec, and concurrent worktree creation are all non-issues by construction.

Guard 4 uses reachability, not "is HEAD an ancestor of the default", on purpose: a new worktree is often cut from a feature branch rather than the default, and reachability still freshens it — its base commit is reachable from that feature branch. It scans only `refs/heads` (local branches), for two reasons: remote-tracking refs can be pruned, so counting them would let a `reset` strand a commit that lives nowhere durable; and a worktree deliberately based on a remote ref or a tag (its base on no local branch) is meant to stay on that base, not be pulled onto the default.

### Worked cases

| Worktree created from… | Outcome |
| ---------------------- | ------- |
| New branch off a stale local default | reset to latest origin default |
| New branch cut from `feature/x` (which keeps its commits) | reset to latest origin default |
| Checkout of a tracking branch (guard 2) | left untouched |
| Untracked branch whose name matches a remote branch (guard 3) | left untouched |
| Local-only branch with unique commits (guard 4) | left untouched |
| A branch based on a remote ref or tag, no local copy (guard 4) | left on that base |
| A worktree with uncommitted changes (guard 5) | left untouched |
| A clean local branch fully merged into the default | reset — it carries no unique work (guard 4 passes) |
| Machine offline / no remote | left on its created base |

The merged-branch row is the deliberate edge of guard 4: a clean branch whose every commit already lives on another local branch is treated as fresh, because moving it to the latest default loses nothing. Protection is for *work and identity* — uncommitted changes, a tracking upstream, a remote-named branch, or commits on no other local branch — not for the mere prior existence of a branch name.

## Failure semantics

The plugin fetches from a remote and rewrites a branch ref, so its repeat and concurrent behavior is part of the contract.

- **Second run** — idempotent. After a freshen the branch sits at the fetched default tip, which no other local branch points at, so guard 4 then leaves it alone (a skip, not a re-reset). If the user has since edited or committed, guards 4 or 5 skip it. Either way, nothing is lost.
- **Check-to-reset window** — guard 5 (clean tree) is re-evaluated immediately before `reset --hard`, after the fetch. The fetch is the only slow step, so anything written into the worktree while it runs is caught and the worktree is left alone, rather than clobbered by a reset acting on a stale cleanliness check.
- **Concurrent runs** — safe by construction. Each event acts on its own worktree via `git -C`, and `fetch origin HEAD` writes only the per-worktree `FETCH_HEAD`; no shared ref is locked, so sibling worktrees created at once never contend.
- **Offline / no remote** — `fetch origin HEAD` fails, the worktree is left on the base herdr gave it, and the plugin exits 0 with a logged reason. Nothing is removed or rewritten.
- **Exit code** — 0 on every decision (a reset, or a guard leaving the worktree alone). Non-zero only when git cannot run at all, when `HERDR_PLUGIN_EVENT_JSON` is missing or unusable, or when the final `reset` fails after every guard passed — the one place a failure is genuinely unexpected.

## Non-goals

- Does not modify the user's local default branch or primary checkout — only the just-created worktree's branch.
- Does not protect a branch solely because its name existed before; protection is for work and identity (guards 2–5).
- Does not check out a remote branch that matches the worktree's name — out of scope.
- Does not run build, install, or setup steps in the new worktree — out of scope.
- Does not add configuration; the remote is `origin` and the base is its live default.

## Decisions

- **Guarded reset over an unconditional reset** — `worktree.created` carries no flag distinguishing a new branch from a checkout of an existing branch, so an unconditional `reset --hard` would discard committed work; the guards make that loss unrepresentable (guard 5's `--contains` proves every commit up to HEAD lives on another ref). Rejected: always reset to the default, unsafe for existing-branch worktrees.
- **Reachability-from-another-ref over fast-forward-only** — fast-forward-only refuses to freshen a worktree cut from a feature branch, a common way to start new work; reachability freshens it while still refusing a branch with unique commits. Rejected: `git merge --ff-only`, too conservative for the dominant workflow.
- **Reachability over `refs/heads` only, not `refs/remotes`** — remote-tracking refs can be pruned, so counting them toward "lives on another ref" would let a reset strand a commit that then becomes unreachable; local branches are durable. It also keeps a worktree deliberately based on a remote ref or tag on that base. Rejected: scanning `refs/remotes` too, which reopens a stale-ref data-loss path and over-eagerly resets intentionally remote-based worktrees.
- **`fetch origin HEAD` + `reset --hard FETCH_HEAD` over resolving the default branch by name** — fetching the remote's HEAD gets the live default tip without naming it, so there is no local `origin/HEAD` to go stale, no ambiguous `origin/<name>` revspec, and no shared remote-tracking ref to lock under concurrency. Rejected: `symbolic-ref`/`set-head --auto` to find the name then `fetch origin <name>`, which reintroduces stale-default, ambiguity, and ref-lock-contention failure modes.
- **Local guards before the network** — the eligibility checks are ordered so a worktree that will be left alone (tracking, remote-named, dirty, or work-carrying) is rejected before any fetch, sparing a remote round-trip on the common skip cases.
- **Node single-file, zero dependencies** — matches herdr's documented plugin examples (`command = ["node", …]`), runs natively on Linux/macOS/Windows so the `platforms` claim is honest, parses the event JSON with no extra tool, and stays skimmable for herdr's install-time trust review. Rejected: bash + python/jq (not Windows-native, extra dependency); a Rust binary (per-platform build and distribution, heavy for a fetch-and-reset).
- **Post-creation reset over a pre-creation base** — herdr exposes no pre-create hook and its in-TUI sidebar create has no base field, so the only interception point is the post-creation `worktree.created` event; resetting the freshly created clean worktree is equivalent to having based it on the latest default. Rejected: a CLI wrapper passing `--base`, which cannot cover sidebar-created worktrees.

## Open decisions

- None. Published as `persiyanov/herdr-fresh-worktree`; herdr plugin `id` is `persiyanov.worktree-fresh`.

## Related specs

- None. This is a standalone plugin; it depends only on herdr's plugin manifest and `worktree.created` event contract (herdr 0.7.0+).
