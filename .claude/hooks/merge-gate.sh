#!/usr/bin/env bash
# PreToolUse hook (Bash: gh pr merge).
# Refuses the merge unless
#   1. the PR carries the `review: ready` label (the parent session adds it after
#      the review agent says READY; forks never add it), and
#   2. for PRs touching Windows native code (packages/native/cpp/win/**,
#      packages/native/src/win/**), a successful platform-smoke run exists for the
#      PR's head commit.
# It fails closed: anything it cannot verify, including its own errors, is refused.
# A refused merge is easy to retry; a bad merge is not.
set -euo pipefail

READY_LABEL="review: ready"
HERE="$(cd "$(dirname "$0")" && pwd)"

deny() {
  jq -n --arg reason "$1" '{
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: $reason
    }
  }'
  exit 0
}
trap 'deny "merge gate: internal error (line $LINENO); refusing the merge."' ERR

input="$(cat)"
command="$(jq -r '.tool_input.command // ""' <<<"$input")"
[[ "$command" == *"gh pr merge"* ]] || exit 0

raw_count="$(grep -o 'gh pr merge' <<<"$command" | wc -l | tr -d ' ')"
(( raw_count < 2 )) || deny "merge gate: the command runs \`gh pr merge\` more than once. Merge one PR per command."

parsed="$(python3 -I "$HERE/lib/parse-merge-command.py" <<<"$command" 2>/dev/null)"
count="$(jq -r .count <<<"$parsed")"
# A merge hidden in a quoted string (bash -c "...", eval, ...) cannot be checked.
[[ "$count" == "1" ]] || deny "merge gate: \`gh pr merge\` appears inside a quoted string or nested shell. Run it as a plain command."

target="$(jq -r '.target // ""' <<<"$parsed")"
repo="$(jq -r '.repo // ""' <<<"$parsed")"
repo_args=()
[[ -n "$repo" ]] && repo_args=(--repo "$repo")

if [[ -z "$target" ]]; then
  # Without an argument gh merges the PR of the current branch, which the hook
  # can only know when the command does not change directory first.
  [[ "$(jq -r .cd_before <<<"$parsed")" == "false" ]] \
    || deny "merge gate: \`cd ... && gh pr merge\` without a PR argument; the target is unknown. Pass the PR number."
  target="$(gh pr view ${repo_args[@]+"${repo_args[@]}"} --json number --jq .number 2>/dev/null || true)"
  [[ -n "$target" ]] || deny "merge gate: could not tell which PR \`gh pr merge\` targets. Pass the PR number."
fi

info="$(gh pr view "$target" ${repo_args[@]+"${repo_args[@]}"} --json number,labels,headRefOid 2>/dev/null || true)"
[[ -n "$info" ]] || deny "merge gate: could not read PR \"$target\" with gh. Pass a PR number or URL, and retry once gh works."
pr="$(jq -r .number <<<"$info")"
[[ "$pr" =~ ^[0-9]+$ ]] || deny "merge gate: gh returned no PR number for \"$target\"."

has_label="$(jq --arg l "$READY_LABEL" '[.labels[].name | select(. == $l)] | length' <<<"$info")"
if [[ "$has_label" == "0" ]]; then
  deny "merge gate: PR #$pr has no \"$READY_LABEL\" label. Run the review agent in the parent session; only after it says READY, add the label (gh pr edit $pr --add-label \"$READY_LABEL\") and merge."
fi

# The files field of `gh pr view` stops at 100 entries; the REST API paginates.
files="$(GH_REPO="$repo" gh api --paginate "repos/{owner}/{repo}/pulls/$pr/files" --jq '.[].filename' 2>/dev/null || true)"
[[ -n "$files" ]] || deny "merge gate: could not list the files of PR #$pr."

if grep -qE '^packages/native/(cpp|src)/win/' <<<"$files"; then
  sha="$(jq -r .headRefOid <<<"$info")"
  runs="$(gh run list ${repo_args[@]+"${repo_args[@]}"} --workflow platform-smoke.yml --commit "$sha" --status success --json databaseId --jq 'length' 2>/dev/null || echo 0)"
  if [[ "$runs" == "0" || -z "$runs" ]]; then
    deny "merge gate: PR #$pr changes Windows native code, and no successful platform-smoke run exists for its head ${sha:0:7}. Run it manually (gh workflow run platform-smoke.yml --ref <branch>), wait for green, then merge."
  fi
fi

exit 0
