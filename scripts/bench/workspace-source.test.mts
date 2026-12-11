import { describe, expect, it } from "vitest";

import { resolveWorkspaceSource } from "./workspace-source.mts";

const roots = { head: "/repo", base: "/repo/.bench-base" };

describe("resolveWorkspaceSource", () => {
  it("resolves core to the head sources for a head importer", () => {
    expect(
      resolveWorkspaceSource(
        "@napolab/texture-bridge-core",
        "/repo/packages/renderer/src/bridge.ts",
        roots,
      ),
    ).toBe("/repo/packages/core/src/index.ts");
  });

  it("resolves core to the base sources for an importer inside the base checkout", () => {
    expect(
      resolveWorkspaceSource(
        "@napolab/texture-bridge-core",
        "/repo/.bench-base/packages/renderer/src/bridge.ts",
        roots,
      ),
    ).toBe("/repo/.bench-base/packages/core/src/index.ts");
  });

  it("resolves the electron subpath of core to its own entry", () => {
    expect(
      resolveWorkspaceSource(
        "@napolab/texture-bridge-core/electron",
        "/repo/.bench-base/packages/renderer/src/bridge.ts",
        roots,
      ),
    ).toBe("/repo/.bench-base/packages/core/src/electron.ts");
  });

  it("uses the head when no base is checked out", () => {
    expect(
      resolveWorkspaceSource("@napolab/texture-bridge-core", "/repo/.bench-base/x.ts", {
        head: "/repo",
        base: "",
      }),
    ).toBe("/repo/packages/core/src/index.ts");
  });

  it("does not take a sibling directory that only shares the base prefix", () => {
    expect(
      resolveWorkspaceSource("@napolab/texture-bridge-core", "/repo/.bench-base-old/x.ts", roots),
    ).toBe("/repo/packages/core/src/index.ts");
  });

  it("leaves other specifiers to vite", () => {
    expect(
      resolveWorkspaceSource("neverthrow", "/repo/packages/renderer/src/bridge.ts", roots),
    ).toBeUndefined();
    expect(resolveWorkspaceSource("@napolab/texture-bridge-core", undefined, roots)).toBe(
      "/repo/packages/core/src/index.ts",
    );
  });
});
