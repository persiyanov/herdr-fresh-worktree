# Fresh Worktree — a herdr plugin

Start every new [herdr](https://herdr.dev) worktree from the latest `main` instead of a stale local base — without ever disturbing a worktree that already holds work.

When herdr creates a worktree, this plugin moves its new branch onto `origin`'s latest default branch (`main`, `master`, or whatever the remote's HEAD points at — it asks the remote, so the name never matters). It does this only when the worktree carries no work or identity of its own.

## What it does

On herdr's `worktree.created` event it runs `git fetch origin HEAD` + `git reset --hard FETCH_HEAD` against the new worktree — but only when **all** of these hold:

| It freshens when… | It leaves the worktree alone when… |
| --- | --- |
| the branch has no tracking upstream | the branch tracks an upstream |
| no `origin/<branch>` of the same name exists | a remote branch of the same name exists |
| the working tree is clean | the working tree has uncommitted changes |
| its commits live on another local branch | it holds commits on no other local branch (incl. a remote-ref/tag base) |

It never touches your local default branch or your primary checkout — only the just-created worktree's branch. Protection is for **work and identity**: a clean branch whose commits already live elsewhere (e.g. one fully merged into the default) is treated as fresh and moved to the latest default — nothing is lost. See [`specs/worktree-fresh.md`](specs/worktree-fresh.md) for the full contract.

## Requirements

- herdr 0.7.0+ (the plugin system).
- `node` and `git` on your `PATH`. No npm dependencies.

## Install

Link a local checkout:

```bash
herdr plugin link /path/to/herdr-worktree-fresh
```

Or install from the published repo:

```bash
herdr plugin install persiyanov/herdr-fresh-worktree
```

That's it — create a worktree in herdr and the new one starts on fresh `main`.

## Develop

```bash
node --test
```

The tests build throwaway git repositories and exercise every guard, plus idempotency, concurrent creation, the offline path, and the exit-code contract. They need only `node` and `git`.

## License

MIT — see [LICENSE](LICENSE).
