import { describe, expect, it } from "vitest";

import { touchedBy, touchesNative } from "./changed-paths.mts";

describe("touchesNative", () => {
  it.each([
    "packages/native/src/lib.rs",
    "packages/native/src/mac/mod.rs",
    "packages/native/cpp/mac/syphon_bridge.mm",
    "packages/native/benches/gpu.rs",
    "packages/native/build.rs",
    "packages/native/Cargo.toml",
    "Cargo.toml",
    "Cargo.lock",
    "vendor/syphon-src",
    "rust-toolchain.toml",
    "rust-toolchain",
    ".cargo/config.toml",
    ".cargo/config",
    "packages/native/rust-toolchain.toml",
    "packages/native/.cargo/config.toml",
  ])("is true for %s, which the Rust benches build from", (file) => {
    expect(touchesNative([file])).toBe(true);
  });

  it.each([
    "packages/native/index.d.ts",
    "packages/native/package.json",
    "packages/native/bench/hot-path.mjs",
    "packages/native/CHANGELOG.md",
    "packages/renderer/src/bridge.ts",
    "scripts/bench/pre-push.mts",
    "vendored/file.rs",
    "packages/core/.cargo/config.toml",
  ])("is false for %s, which no Rust bench compiles", (file) => {
    expect(touchesNative([file])).toBe(false);
  });

  it("is true when any one file of the change is native", () => {
    expect(touchesNative(["packages/core/src/a.ts", "packages/native/src/lib.rs"])).toBe(true);
  });

  it("is false for an empty change", () => {
    expect(touchesNative([])).toBe(false);
  });
});

describe("touchedBy", () => {
  it("runs only the JS benches for a TypeScript change", () => {
    expect(touchedBy(["packages/renderer/src/bridge.ts"])).toEqual({ js: true, native: false });
  });

  it("runs both for a Rust change, which is under packages/ too", () => {
    expect(touchedBy(["packages/native/src/lib.rs"])).toEqual({ js: true, native: true });
  });

  it("runs only the Rust benches for a lock file or vendor change", () => {
    expect(touchedBy(["Cargo.lock", "vendor/syphon-src"])).toEqual({ js: false, native: true });
  });

  it("runs the JS benches when the hook itself changed", () => {
    expect(touchedBy(["scripts/bench/summary.mts"])).toEqual({ js: true, native: false });
  });

  it("runs nothing for a docs change", () => {
    expect(touchedBy(["docs/task.md", "README.md"])).toEqual({ js: false, native: false });
  });
});
