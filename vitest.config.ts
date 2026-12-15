import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { resolveWorkspaceSource } from "./scripts/bench/workspace-source.mts";

import type { Plugin } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url)).replace(/\/$/, "");

const benchBaseRoot = process.env.BENCH_BASE_ROOT ?? "";

// Loads core from the checkout the importer lives in, so a base module is measured with the base's core.
const workspaceSources = (): Plugin => ({
  name: "bench-workspace-sources",
  enforce: "pre",
  resolveId: (source, importer) =>
    resolveWorkspaceSource(source, importer, { head: root, base: benchBaseRoot }),
});

export default defineConfig({
  test: {
    projects: [
      "packages/core",
      "packages/renderer",
      // Pure logic of the example app (no Electron, no addon).
      {
        test: {
          name: "example",
          root,
          environment: "node",
          include: ["packages/example/src/**/*.test.ts"],
        },
      },
      // Loads the real addon (packages/native/index.js); skipped where it is not built.
      {
        test: {
          name: "native",
          root,
          environment: "node",
          include: ["packages/native/__test__/**/*.test.ts"],
        },
      },
      {
        plugins: [workspaceSources()],
        resolve: {
          // Head and base share one fake electron and one fake native addon: a bench runs in node, without a GPU.
          alias: [
            { find: /^electron$/, replacement: `${root}/packages/bench/src/fake-electron.ts` },
            {
              find: /^@napolab\/texture-bridge$/,
              replacement: `${root}/packages/bench/src/fake-native.ts`,
            },
          ],
        },
        test: {
          name: "unit",
          root,
          environment: "node",
          include: [
            "packages/bench/src/**/*.test.ts",
            "scripts/bench/**/*.test.mts",
            "scripts/native-typings/**/*.test.mts",
            "scripts/release/**/*.test.mts",
          ],
          benchmark: { include: ["packages/*/src/**/*.bench.ts"] },
          // Read by @napolab/texture-bridge-bench's abBench; the pre-push hook sets the env.
          provide: {
            benchHeadRoot: root,
            benchBaseRoot,
            benchAccept: process.env.BENCH_ACCEPT ?? "",
          },
        },
      },
    ],
  },
});
