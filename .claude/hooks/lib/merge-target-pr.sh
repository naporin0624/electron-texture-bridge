# shellcheck shell=bash
# Sourced by the PreToolUse merge gate.
# merge_target_pr <command>: prints the PR number `gh pr merge` will act on, or nothing.
merge_target_pr() {
  local command="$1" args pr
  [[ "$command" == *"gh pr merge"* ]] || return 0
  args="${command#*gh pr merge}"
  # Only look at this gh invocation, not at commands chained after it.
  args="${args%%[;&|]*}"
  pr="$(grep -oE '(^|[[:space:]])[0-9]+([[:space:]]|$)|/pull/[0-9]+' <<<"$args" | grep -oE '[0-9]+' | head -n1 || true)"
  if [[ -z "$pr" ]]; then
    # Without a number gh merges the current branch's PR.
    pr="$(gh pr view --json number --jq .number 2>/dev/null || true)"
  fi
  printf '%s' "$pr"
}
