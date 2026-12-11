import { describe, expect, it } from "vitest";

import {
  expectsMeasurements,
  firstRoundStatus,
  headBuildStatus,
  targetRunStatus,
} from "./native-run.mts";

const measurement = { target: "cpu", id: "a", ms: 1 };

describe("expectsMeasurements", () => {
  it.each(["darwin", "win32"] as const)("expects every target to measure on %s", (platform) => {
    expect(expectsMeasurements("cpu", platform)).toBe(true);
    expect(expectsMeasurements("gpu", platform)).toBe(true);
    expect(expectsMeasurements("round_trip", platform)).toBe(true);
  });

  it("expects only the GPU-free target to measure elsewhere: the GPU mains are empty there", () => {
    expect(expectsMeasurements("cpu", "linux")).toBe(true);
    expect(expectsMeasurements("gpu", "linux")).toBe(false);
    expect(expectsMeasurements("round_trip", "linux")).toBe(false);
  });
});

describe("targetRunStatus", () => {
  const ok = {
    target: "cpu",
    exitCode: 0,
    measurements: [measurement],
    problems: [],
    platform: "darwin",
  } as const;

  it("is ok when the run exited 0 and measured", () => {
    expect(targetRunStatus(ok)).toEqual({ kind: "ok" });
  });

  it("fails a run that exited non-zero", () => {
    expect(targetRunStatus({ ...ok, exitCode: 101 })).toEqual({
      kind: "failed",
      reason: "cpu exited with 101",
    });
  });

  it("fails a run killed by a signal", () => {
    expect(targetRunStatus({ ...ok, exitCode: null })).toEqual({
      kind: "failed",
      reason: "cpu exited with a signal",
    });
  });

  it("fails a run that exited 0 without a readable measurement", () => {
    expect(targetRunStatus({ ...ok, measurements: [] })).toEqual({
      kind: "failed",
      reason: "cpu exited 0 but left no criterion measurement to read",
    });
  });

  it("lets a target without a GPU backend on this platform measure nothing", () => {
    expect(targetRunStatus({ ...ok, target: "gpu", measurements: [], platform: "linux" })).toEqual({
      kind: "ok",
    });
  });

  it("fails a run whose criterion output could not be read", () => {
    expect(targetRunStatus({ ...ok, problems: ["syphon_x/new: sample.json is missing"] })).toEqual({
      kind: "failed",
      reason: "cpu: syphon_x/new: sample.json is missing",
    });
  });
});

describe("headBuildStatus", () => {
  it("fails when cargo bench --no-run failed", () => {
    expect(headBuildStatus(undefined)).toEqual({
      kind: "failed",
      reason: "cargo bench --no-run failed",
    });
  });

  it("fails when cargo built no bench executable", () => {
    expect(headBuildStatus([])).toEqual({
      kind: "failed",
      reason: "cargo bench --no-run reported no bench executable",
    });
  });

  it("passes the executables on", () => {
    const exes = [{ target: "cpu", executable: "/t/cpu-1" }];
    expect(headBuildStatus(exes)).toEqual({ kind: "built", exes });
  });
});

describe("firstRoundStatus", () => {
  it("fails when the head's first round measured nothing", () => {
    expect(firstRoundStatus([[], [measurement]])).toEqual({
      kind: "failed",
      reason: "the head measured nothing",
    });
  });

  it("fails when there is no round", () => {
    expect(firstRoundStatus([])).toEqual({ kind: "failed", reason: "the head measured nothing" });
  });

  it("is ok when the first round measured", () => {
    expect(firstRoundStatus([[measurement]])).toEqual({ kind: "ok" });
  });
});
