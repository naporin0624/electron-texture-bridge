# Sourced by PostToolUse hooks on `gh pr merge`.
# merged_pr_number <hook-input-json>: prints the PR number, or nothing.
merged_pr_number() {
  local input="$1" command args pr output
  command="$(jq -r '.tool_input.command // ""' <<<"$input")"
  # The hook's `if` filter also lets through commands that never run `gh pr merge`
  # (e.g. a `gh pr view` in a compound command); never guess a number for those.
  [[ "$command" == *"gh pr merge"* ]] || return 0
  # First bare number or /pull/<n> URL after "gh pr merge".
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
  printf '%s' "$pr"
}
