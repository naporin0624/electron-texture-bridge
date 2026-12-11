#!/usr/bin/env bash
# PostToolUse hook (Bash: gh pr merge).
# Once GitHub reports the PR as MERGED, tell Claude to remove its worktree and branches.
set -euo pipefail

input="$(cat)"
# shellcheck source=lib/merged-pr-number.sh
source "$(dirname "$0")/lib/merged-pr-number.sh"
pr="$(merged_pr_number "$input")"
[[ -z "$pr" ]] && exit 0

# --auto merges later, so only react once GitHub reports MERGED.
[[ "$(gh pr view "$pr" --json state --jq .state 2>/dev/null || true)" == "MERGED" ]] || exit 0

# Only the digit-validated PR number reaches the model; branch names and titles do not.
jq -n --arg pr "$pr" '{
  hookSpecificOutput: {
    hookEventName: "PostToolUse",
    additionalContext: ("PR #" + $pr + " がマージされました。.claude/skills/cleaning-up-merged-branches/SKILL.md の手順で、この PR の worktree・local branch・remote branch と、ほかのマージ済みの残りを消してください。")
  },
  systemMessage: ("PR #" + $pr + " のマージを検知: worktree と branch を片付けます")
}'
