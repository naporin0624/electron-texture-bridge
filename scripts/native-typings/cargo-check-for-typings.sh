#!/usr/bin/env bash
# Lets `napi build --dts` produce packages/native/native.d.ts without building
# the addon, so CI can check the committed typings on ubuntu (#223).
#
# Pass this script as `CARGO=` to `napi build`. napi-rs v2's `type-def`
# feature writes the type definitions while the `#[napi]` macros expand,
# before type checking, so `cargo check --lib` is enough to fill
# TYPE_DEF_TMP_PATH. The definitions do not depend on the target: no
# `#[napi]` export is behind `#[cfg(target_os)]`, and a Linux and a macOS
# expansion produce the same lines. check-napi-cfg.mts enforces that rule
# (run by `pnpm lint` and before generation in CI; see
# .claude/rules/native-napi-exports.md).
#
# The crate does not type-check on Linux (the platform modules are mac/win
# only), so a failing `cargo check` is reported but not fatal. What gates the
# result is the type definition file: if it is empty, nothing was expanded and
# this script fails. A syntax error that stops expansion half way shows up as
# a diff against the committed native.d.ts.
#
# napi then copies the build artifact next to the package, so an empty
# placeholder is left where it looks for one. Only `build` is rewritten; any
# other subcommand goes to cargo unchanged.
set -euo pipefail

# The lib target's file name, as napi derives it from the package name.
readonly ARTIFACT="libelectron_texture_bridge_native"

if [ "${1:-}" != "build" ]; then
  exec cargo "$@"
fi
shift

if [ -z "${CARGO_TARGET_DIR:-}" ]; then
  echo "cargo-check-for-typings: set CARGO_TARGET_DIR so the placeholder lands where napi looks" >&2
  exit 2
fi
if [ -z "${TYPE_DEF_TMP_PATH:-}" ]; then
  echo "cargo-check-for-typings: TYPE_DEF_TMP_PATH is not set; run this through napi build" >&2
  exit 2
fi

# The placeholder goes to target/{debug,release}. --target and --profile move
# napi's artifact directory (target/<triple>/<profile>), which this script does
# not model, so refuse them rather than leave the placeholder in the wrong place.
profile="debug"
for arg in "$@"; do
  case "$arg" in
    --release) profile="release" ;;
    --target | --target=* | --profile | --profile=*)
      echo "cargo-check-for-typings: unsupported option $arg; only the default and --release artifact directories are modelled" >&2
      exit 2
      ;;
  esac
done

status=0
cargo check --lib "$@" || status=$?
if [ "$status" -ne 0 ]; then
  echo "cargo-check-for-typings: cargo check exited with $status; the crate only type-checks on macOS and Windows" >&2
fi

if [ ! -s "$TYPE_DEF_TMP_PATH" ]; then
  echo "cargo-check-for-typings: no type definitions were written to $TYPE_DEF_TMP_PATH" >&2
  exit 1
fi

mkdir -p "$CARGO_TARGET_DIR/$profile"
case "$(uname -s)" in
  Darwin) ext=".dylib" ;;
  *) ext=".so" ;;
esac
: > "$CARGO_TARGET_DIR/$profile/$ARTIFACT$ext"
