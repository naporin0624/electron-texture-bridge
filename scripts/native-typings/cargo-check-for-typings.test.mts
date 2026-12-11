import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const wrapper = fileURLToPath(new URL("./cargo-check-for-typings.sh", import.meta.url));

const ARTIFACT = "libelectron_texture_bridge_native";

/** A stand-in `cargo` that records its arguments and, when asked, writes a type definition the way napi-derive does. */
const FAKE_CARGO = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_CARGO_LOG"
if [ "\${FAKE_WRITE_TYPEDEF:-0}" = 1 ]; then printf '{"kind":"fn","name":"x"}\\n' >> "$TYPE_DEF_TMP_PATH"; fi
exit "\${FAKE_EXIT:-0}"
`;

type Sandbox = {
  readonly dir: string;
  readonly bin: string;
  readonly log: string;
  readonly typedef: string;
  readonly target: string;
};

const createSandbox = (): Sandbox => {
  const dir = mkdtempSync(join(tmpdir(), "cargo-check-for-typings-"));
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "cargo"), FAKE_CARGO);
  chmodSync(join(bin, "cargo"), 0o755);
  return {
    dir,
    bin,
    log: join(dir, "cargo.log"),
    typedef: join(dir, "typedef.tmp"),
    target: join(dir, "target"),
  };
};

const runWrapper = (
  sandbox: Sandbox,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
) =>
  spawnSync("bash", [wrapper, ...args], {
    encoding: "utf8",
    env: {
      PATH: `${sandbox.bin}:${process.env.PATH ?? ""}`,
      FAKE_CARGO_LOG: sandbox.log,
      TYPE_DEF_TMP_PATH: sandbox.typedef,
      CARGO_TARGET_DIR: sandbox.target,
      ...env,
    },
  });

const loggedCalls = (sandbox: Sandbox): readonly string[] =>
  existsSync(sandbox.log) ? readFileSync(sandbox.log, "utf8").trim().split("\n") : [];

const placeholderExists = (sandbox: Sandbox, profile: string): boolean =>
  [".so", ".dylib"].some((ext) => existsSync(join(sandbox.target, profile, `${ARTIFACT}${ext}`)));

// The wrapper is a bash script driven through a bash fake cargo.
describe.skipIf(process.platform === "win32")("cargo-check-for-typings.sh", () => {
  const state: { sandbox: Sandbox | undefined } = { sandbox: undefined };
  const sandbox = (): Sandbox => {
    if (state.sandbox === undefined) throw new Error("sandbox not created");
    return state.sandbox;
  };

  beforeEach(() => {
    state.sandbox = createSandbox();
  });

  afterEach(() => {
    if (state.sandbox !== undefined) rmSync(state.sandbox.dir, { recursive: true, force: true });
  });

  it("runs `cargo check --lib` with napi's flags instead of `cargo build`", () => {
    const result = runWrapper(sandbox(), ["build", "--message-format", "short"], {
      FAKE_WRITE_TYPEDEF: "1",
    });
    expect(result.status).toBe(0);
    expect(loggedCalls(sandbox())).toStrictEqual(["check --lib --message-format short"]);
  });

  it("leaves a placeholder where napi copies the debug artifact from", () => {
    runWrapper(sandbox(), ["build"], { FAKE_WRITE_TYPEDEF: "1" });
    expect(placeholderExists(sandbox(), "debug")).toBe(true);
  });

  it("uses the release directory when napi passes --release", () => {
    runWrapper(sandbox(), ["build", "--release"], { FAKE_WRITE_TYPEDEF: "1" });
    expect(placeholderExists(sandbox(), "release")).toBe(true);
    expect(placeholderExists(sandbox(), "debug")).toBe(false);
  });

  it.each([
    ["--target", ["build", "--target", "aarch64-apple-darwin"]],
    ["--target=", ["build", "--target=aarch64-apple-darwin"]],
    ["--profile", ["build", "--profile", "dev"]],
    ["--profile=", ["build", "--profile=dev"]],
  ])("rejects %s, which would move napi's artifact directory", (_flag, args) => {
    const result = runWrapper(sandbox(), args, { FAKE_WRITE_TYPEDEF: "1" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("unsupported");
    expect(loggedCalls(sandbox())).toStrictEqual([]);
    expect(placeholderExists(sandbox(), "debug")).toBe(false);
  });

  it("succeeds when cargo check fails but the type definitions were written", () => {
    const result = runWrapper(sandbox(), ["build"], { FAKE_WRITE_TYPEDEF: "1", FAKE_EXIT: "101" });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("cargo check exited with 101");
  });

  it("fails when no type definitions were written", () => {
    const result = runWrapper(sandbox(), ["build"], { FAKE_EXIT: "101" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("no type definitions");
    expect(placeholderExists(sandbox(), "debug")).toBe(false);
  });

  it("passes any other cargo subcommand through unchanged", () => {
    const result = runWrapper(sandbox(), ["metadata", "--format-version", "1"], { FAKE_EXIT: "3" });
    expect(result.status).toBe(3);
    expect(loggedCalls(sandbox())).toStrictEqual(["metadata --format-version 1"]);
  });

  it("refuses to run without CARGO_TARGET_DIR", () => {
    const result = runWrapper(sandbox(), ["build"], {
      FAKE_WRITE_TYPEDEF: "1",
      CARGO_TARGET_DIR: "",
    });
    expect(result.status).toBe(2);
    expect(loggedCalls(sandbox())).toStrictEqual([]);
  });
});
