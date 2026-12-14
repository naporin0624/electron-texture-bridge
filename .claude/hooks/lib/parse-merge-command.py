"""Parse a Bash command line for the merge gate.

Prints JSON: {"count": <number of `gh pr merge` invocations>,
              "target": <first positional argument or null>,
              "repo": <--repo/-R value or null>,
              "prefixed": <true when anything precedes `gh` in its simple
                           command, e.g. `GH_REPO=x gh pr merge`, `env gh ...`>}
Tokens come from shlex with shell punctuation split off, so quoted text
(`--subject "release 400"`, `echo "gh pr merge"`) is never read as an argument.
"""
import json
import shlex
import sys

# `gh pr merge` flags that take a value (gh 2.x).
VALUE_FLAGS = {
    "-t", "--subject", "-b", "--body", "-F", "--body-file",
    "-A", "--author-email", "--match-head-commit", "-R", "--repo",
}
SEPARATORS = {";", "&&", "||", "|", "&", "(", ")", ";;", "|&"}


def tokenize(command):
    lexer = shlex.shlex(command, posix=True, punctuation_chars=";&|()")
    lexer.whitespace_split = True
    return list(lexer)


def parse(command):
    tokens = tokenize(command)
    result = {"count": 0, "target": None, "repo": None, "prefixed": False}
    segment_start = 0
    i = 0
    while i < len(tokens):
        if tokens[i] in SEPARATORS:
            segment_start = i + 1
        elif tokens[i : i + 3] == ["gh", "pr", "merge"]:
            result["count"] += 1
            if result["count"] == 1:
                result["prefixed"] = i > segment_start
                read_args(tokens[i + 3 :], result)
            i += 3
            continue
        i += 1
    return result


def read_args(args, result):
    pending_flag = None
    for token in args:
        if token in SEPARATORS:
            return
        if pending_flag is not None:
            if pending_flag in ("-R", "--repo"):
                result["repo"] = token
            pending_flag = None
            continue
        if token.startswith("-"):
            name, has_eq, value = token.partition("=")
            if name in ("-R", "--repo") and has_eq:
                result["repo"] = value
            elif name in VALUE_FLAGS and not has_eq:
                pending_flag = name
            continue
        if result["target"] is None:
            result["target"] = token


def main():
    print(json.dumps(parse(sys.stdin.read())))


main()
