#!/usr/bin/env bash
# PreToolUse hook (Bash: gh pr merge).
# Refuses the merge unless
#   1. the PR carries the `review: ready` label (the parent session adds it after
#      the review agent says READY; forks never add it), and
#   2. for PRs touching Windows native code (packages/native/cpp/win/**,
#      packages/native/src/win/**), a successful platform-smoke run exists for the
#      PR's head commit.
# Anything it cannot verify is refused too: a merge is easy to retry, a bad one is not.
set -euo pipefail

READY_LABEL="review: ready"

input="$(cat)"
command="$(jq -r '.tool_input.command // ""' <<<"$input")"
[[ "$command" == *"gh pr merge"* ]] || exit 0

# shellcheck source=lib/merge-target-pr.sh
source "$(dirname "$0")/lib/merge-target-pr.sh"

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

pr="$(merge_target_pr "$command")"
[[ -n "$pr" ]] || deny "merge gate: could not tell which PR \`gh pr merge\` targets. Pass the PR number explicitly."

info="$(gh pr view "$pr" --json labels,files,headRefOid 2>/dev/null || true)"
[[ -n "$info" ]] || deny "merge gate: could not read PR #$pr with gh. Retry once gh works."

has_label="$(jq --arg l "$READY_LABEL" '[.labels[].name | select(. == $l)] | length' <<<"$info")"
if [[ "$has_label" == "0" ]]; then
  deny "merge gate: PR #$pr has no \"$READY_LABEL\" label. Run the review agent in the parent session; only after it says READY, add the label (gh pr edit $pr --add-label \"$READY_LABEL\") and merge."
fi

touches_win="$(jq '[.files[].path | select(startswith("packages/native/cpp/win/") or startswith("packages/native/src/win/"))] | length' <<<"$info")"
if [[ "$touches_win" != "0" ]]; then
  sha="$(jq -r .headRefOid <<<"$info")"
  runs="$(gh run list --workflow platform-smoke.yml --commit "$sha" --status success --json databaseId --jq 'length' 2>/dev/null || echo 0)"
  if [[ "$runs" == "0" ]]; then
    deny "merge gate: PR #$pr changes Windows native code, and no successful platform-smoke run exists for its head ${sha:0:7}. Run it manually (gh workflow run platform-smoke.yml --ref <branch>), wait for green, then merge."
  fi
fi

exit 0
