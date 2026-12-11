import { mkdirSync, mkdtempSync, openSync, closeSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { benchProcessEnv, readCriterionDir, runTarget } from "./native-bench.mts";

const benchmarkJson = JSON.stringify({ full_id: "preview_gate/x 600 frames" });
const sampleJson = JSON.stringify({ iters: [10, 20], times: [50_000, 80_000] });

const writeBenchmark = (
  dir: string,
  name: string,
  files: Readonly<Record<string, string>>,
): void => {
  const newDir = join(dir, name, "new");
  mkdirSync(newDir, { recursive: true });
  for (const [file, content] of Object.entries(files)) writeFileSync(join(newDir, file), content);
};

describe("readCriterionDir", () => {
  const state = { dir: "" };
  beforeEach(() => {
    state.dir = mkdtempSync(join(tmpdir(), "criterion-"));
  });
  afterEach(() => {
    rmSync(state.dir, { recursive: true, force: true });
  });

  it("reads each benchmark's fastest sample", () => {
    writeBenchmark(state.dir, "preview_gate_x", {
      "benchmark.json": benchmarkJson,
      "sample.json": sampleJson,
    });
    expect(readCriterionDir(state.dir, "cpu")).toEqual({
      measurements: [{ target: "cpu", id: "preview_gate/x 600 frames", ms: 0.004 }],
      problems: [],
    });
  });

  it("reads nothing from an empty or missing directory", () => {
    expect(readCriterionDir(state.dir, "cpu")).toEqual({ measurements: [], problems: [] });
    expect(readCriterionDir(join(state.dir, "absent"), "cpu")).toEqual({
      measurements: [],
      problems: [],
    });
  });

  it("names a benchmark whose sample.json is missing instead of throwing", () => {
    writeBenchmark(state.dir, "preview_gate_x", { "benchmark.json": benchmarkJson });
    expect(readCriterionDir(state.dir, "cpu")).toEqual({
      measurements: [],
      problems: [`${join("preview_gate_x", "new")}: sample.json is missing`],
    });
  });

  it("names a benchmark whose files do not parse", () => {
    writeBenchmark(state.dir, "preview_gate_x", {
      "benchmark.json": "{}",
      "sample.json": sampleJson,
    });
    expect(readCriterionDir(state.dir, "cpu").problems).toEqual([
      `${join("preview_gate_x", "new")}: benchmark.json or sample.json is not criterion's format`,
    ]);
  });
});

describe("runTarget", () => {
  const state = { dir: "", logFd: -1 };
  beforeEach(() => {
    state.dir = mkdtempSync(join(tmpdir(), "criterion-run-"));
    state.logFd = openSync(join(state.dir, "log"), "a");
  });
  afterEach(() => {
    closeSync(state.logFd);
    rmSync(state.dir, { recursive: true, force: true });
  });

  it("fails a target that exits 0 but leaves CRITERION_HOME empty", () => {
    const run = runTarget(
      { target: "cpu", executable: process.execPath },
      { home: join(state.dir, "home"), checkout: state.dir },
      state.logFd,
      ["-e", "process.exit(0)"],
    );
    expect(run.status).toEqual({
      kind: "failed",
      reason: "cpu exited 0 but left no criterion measurement to read",
    });
  });

  it("fails a target that exits non-zero", () => {
    const run = runTarget(
      { target: "cpu", executable: process.execPath },
      { home: join(state.dir, "home"), checkout: state.dir },
      state.logFd,
      ["-e", "process.exit(3)"],
    );
    expect(run.status).toEqual({ kind: "failed", reason: "cpu exited with 3" });
  });
});

describe("benchProcessEnv", () => {
  it("points criterion at its home and dyld at the checkout's vendored frameworks", () => {
    const env = benchProcessEnv({ PATH: "/usr/bin" }, "/tmp/home", "/repo/.bench-base");
    expect(env).toEqual({
      PATH: "/usr/bin",
      CRITERION_HOME: "/tmp/home",
      DYLD_FALLBACK_FRAMEWORK_PATH: join("/repo/.bench-base", "vendor"),
    });
  });

  it("overrides values inherited from the parent environment", () => {
    const env = benchProcessEnv(
      { CRITERION_HOME: "/elsewhere", DYLD_FALLBACK_FRAMEWORK_PATH: "/other/vendor" },
      "/tmp/home",
      "/repo",
    );
    expect(env.CRITERION_HOME).toBe("/tmp/home");
    expect(env.DYLD_FALLBACK_FRAMEWORK_PATH).toBe(join("/repo", "vendor"));
  });
});
