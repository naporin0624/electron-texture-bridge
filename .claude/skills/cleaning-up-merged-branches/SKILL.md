---
name: cleaning-up-merged-branches
description: Use right after a PR is merged (gh pr merge succeeded, or the pr-merged-cleanup hook says so), or when asked to free disk space / prune stale worktrees and branches. Removes the merged PR's worktree, local branch and remote branch, then sweeps other already-merged leftovers.
---

# Cleaning up merged branches

Worktrees here carry `node_modules/` and Rust `target/` directories that easily reach several GB each. Once a PR is merged, its worktree and branches are dead weight — remove them.

## 0. Only after GitHub says MERGED

```bash
gh pr view <n> --json state,headRefName --jq '"\(.state) \(.headRefName)"'
```

`gh pr merge --auto` returns before the merge happens. If the state is not `MERGED`, stop — do nothing.

## 1. Leave the worktree first

Run everything below from the main checkout (repo root), never from inside the worktree you are deleting:

```bash
cd "$(git rev-parse --path-format=absolute --git-common-dir)/.."
git switch main && git pull --ff-only origin main
```

## 2. Remove the worktree

```bash
git worktree list                     # find the path whose [branch] is <headRefName>
du -sh <path>                         # note the size to report it
git worktree remove <path>
```

- Ignored files (`node_modules/`, `target/`) do not block removal.
- If it refuses because of **modified or untracked** files, look at them (`git -C <path> status --short`). Use `--force` only when they are build artefacts or scratch output; if anything looks like unpushed work, ask the user.
- Nested worktrees (e.g. `.worktrees/vitest-bench/.bench-base`) must be removed before their parent.
- Worktrees live in `.worktrees/` (manual) and `.claude/worktrees/agent-*` (Agent isolation) — check both.

## 3. Delete the branches

```bash
git branch -D <headRefName>                       # -D: merge commits make -d unreliable
git push origin --delete <headRefName> || true     # already gone if GitHub auto-deleted it
git fetch --prune origin
git worktree prune
```

Never delete `main` or `release-please--branches--main` (release-please owns it).

## 4. Sweep other merged leftovers

Storage matters, so also clean what earlier sessions left behind. For each worktree / remote branch, ask GitHub whether its PR is merged:

```bash
gh pr list --state merged --head <branch> --json number --jq 'length'
```

Remove only branches whose PR is `MERGED`. Leave open PRs and branches with no PR alone; list those in the report instead of deleting them.

## 5. Report

Tell the user, in Japanese, what was removed and roughly how much space was freed (sum of the `du -sh` values), plus anything left because it was unmerged or dirty.
