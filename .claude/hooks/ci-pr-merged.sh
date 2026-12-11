#!/usr/bin/env bash
# PostToolUse hook (Bash: gh pr merge).
# When the merged PR is CI-related (touches .github/ or its title starts with "ci"),
# tell Claude to follow the speeding-up-ci skill and open a follow-up PR.
set -euo pipefail

input="$(cat)"
command="$(jq -r '.tool_input.command // ""' <<<"$input")"

# PR number: first bare number or /pull/<n> URL after "gh pr merge"; else the current branch's PR.
args="${command#*gh pr merge}"
pr="$(grep -oE '(^|[[:space:]])[0-9]+([[:space:]]|$)|/pull/[0-9]+' <<<"$args" | grep -oE '[0-9]+' | head -n1 || true)"
# Without a number, gh switches back to the default branch after merging, so read
# gh's own "... pull request owner/repo#N" line (digits only) before asking the branch.
if [[ -z "$pr" ]]; then
  output="$(jq -r '[.tool_response.stdout?, .tool_response.stderr?] | map(strings) | join("\n")' <<<"$input" 2>/dev/null || true)"
  pr="$(grep -oE 'pull request [^[:space:]]*#[0-9]+' <<<"$output" | grep -oE '[0-9]+$' | head -n1 || true)"
fi
if [[ -z "$pr" ]]; then
  pr="$(gh pr view --json number --jq .number 2>/dev/null || true)"
fi
[[ -z "$pr" ]] && exit 0

info="$(gh pr view "$pr" --json state,title,files,headRefName 2>/dev/null || true)"
[[ -z "$info" ]] && exit 0

# --auto merges later, so only react once GitHub reports MERGED.
[[ "$(jq -r .state <<<"$info")" == "MERGED" ]] || exit 0

title="$(jq -r .title <<<"$info")"
# Follow-up PRs made by the speeding-up-ci skill must not trigger another one.
[[ "$(jq -r .headRefName <<<"$info")" == ci/speedup-* ]] && exit 0
touches_github="$(jq '[.files[].path | select(startswith(".github/"))] | length' <<<"$info")"
if [[ "$touches_github" == "0" && ! "$title" =~ ^ci(\(|:|!) ]]; then
  exit 0
fi

# Only the digit-validated PR number goes into the context; the title is
# attacker-controllable (anyone can open a PR) and must not reach the model here.
jq -n --arg pr "$pr" '{
  hookSpecificOutput: {
    hookEventName: "PostToolUse",
    additionalContext: ("CI 関連 PR #" + $pr + " がマージされました。今の作業が終わったら、.claude/skills/speeding-up-ci/SKILL.md の手順で CI 高速化と zizmor 対応の follow-up PR を origin/main から別ブランチで作ってください（マージはしない）。")
  },
  systemMessage: ("CI 関連 PR #" + $pr + " のマージを検知: CI 高速化 + zizmor の follow-up PR を作ります")
}'
