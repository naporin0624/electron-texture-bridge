#!/usr/bin/env bash
# PreToolUse hook (Bash: gh pr merge). Registered with "onFailure": "block".
# Refuses the merge unless
#   1. the command is a plain `gh pr merge <PR number or URL> [flags]`, once,
#   2. the PR carries the `review: ready` label (the parent session adds it after
#      the review agent says READY; forks never add it), and
#   3. for PRs touching Windows native code (packages/native/cpp/win/**,
#      packages/native/src/win/**), a successful platform-smoke run exists for the
#      PR's head commit.
# It fails closed: anything it cannot verify, including its own errors, is refused.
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
# A merge hidden in a quoted string (bash -c "...", eval, ...) cannot be checked.
[[ "$(jq -r .count <<<"$parsed")" == "1" ]] \
  || deny "merge gate: \`gh pr merge\` appears inside a quoted string or nested shell. Run it as a plain command."
# Assignments (GH_REPO=...), env, sudo, ... can change what gh acts on.
[[ "$(jq -r .prefixed <<<"$parsed")" == "false" ]] \
  || deny "merge gate: something precedes \`gh pr merge\` in its command (VAR=, env, ...). Run plain \`gh pr merge <PR number or URL>\`."

target="$(jq -r '.target // ""' <<<"$parsed")"
[[ "$target" =~ ^[0-9]+$ || "$target" =~ ^https://github\.com/[^/]+/[^/]+/pull/[0-9]+$ ]] \
  || deny "merge gate: pass the PR number or URL (\`gh pr merge <n>\`); a branch or no argument is not accepted."

repo="$(jq -r '.repo // ""' <<<"$parsed")"
repo_args=()
[[ -n "$repo" ]] && repo_args=(--repo "$repo")

info="$(gh pr view "$target" ${repo_args[@]+"${repo_args[@]}"} --json number,url,labels,headRefOid 2>/dev/null || true)"
[[ -n "$info" ]] || deny "merge gate: could not read PR \"$target\" with gh. Retry once gh works."

# owner/repo/number come from the PR's own URL, so the file and run checks
# look at the PR gh will merge, even when the target is another repo's URL.
url="$(jq -r .url <<<"$info")"
[[ "$url" =~ ^https://github\.com/([^/]+)/([^/]+)/pull/([0-9]+)$ ]] \
  || deny "merge gate: unexpected PR URL from gh: $url"
owner_repo="${BASH_REMATCH[1]}/${BASH_REMATCH[2]}"
pr="${BASH_REMATCH[3]}"

has_label="$(jq --arg l "$READY_LABEL" '[.labels[].name | select(. == $l)] | length' <<<"$info")"
if [[ "$has_label" == "0" ]]; then
  deny "merge gate: PR #$pr has no \"$READY_LABEL\" label. Run the review agent in the parent session; only after it says READY, add the label (gh pr edit $pr --add-label \"$READY_LABEL\") and merge."
fi

# The files field of `gh pr view` stops at 100 entries; the REST API paginates.
files="$(gh api --paginate "repos/$owner_repo/pulls/$pr/files" --jq '.[].filename' 2>/dev/null || true)"
[[ -n "$files" ]] || deny "merge gate: could not list the files of PR #$pr."

if grep -qE '^packages/native/(cpp|src)/win/' <<<"$files"; then
  sha="$(jq -r .headRefOid <<<"$info")"
  runs="$(gh run list --repo "$owner_repo" --workflow platform-smoke.yml --commit "$sha" --status success --json databaseId --jq 'length' 2>/dev/null || echo 0)"
  if [[ -z "$runs" || "$runs" == "0" ]]; then
    deny "merge gate: PR #$pr changes Windows native code, and no successful platform-smoke run exists for its head ${sha:0:7}. Run it manually (gh workflow run platform-smoke.yml --ref <branch>), wait for green, then merge."
  fi
fi

exit 0
