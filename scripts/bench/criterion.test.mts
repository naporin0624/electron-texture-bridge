import { describe, expect, it } from "vitest";

import { parseBenchExecutables, parseCriterionSample } from "./criterion.mts";

const artifact = (kind: string, name: string, executable: string | null): string =>
  JSON.stringify({
    reason: "compiler-artifact",
    target: { kind: [kind], name, src_path: `/x/${name}.rs` },
    executable,
  });

describe("parseBenchExecutables", () => {
  it("keeps the bench targets that built an executable", () => {
    const stdout = [
      JSON.stringify({ reason: "build-script-executed", package_id: "x" }),
      artifact("lib", "native", null),
      artifact("bench", "cpu", "/t/release/deps/cpu-1"),
      artifact("bench", "gpu", "/t/release/deps/gpu-2"),
      JSON.stringify({ reason: "build-finished", success: true }),
    ].join("\n");
    expect(parseBenchExecutables(stdout)).toEqual([
      { target: "cpu", executable: "/t/release/deps/cpu-1" },
      { target: "gpu", executable: "/t/release/deps/gpu-2" },
    ]);
  });

  it("skips the libtest harness cargo builds for the lib", () => {
    expect(parseBenchExecutables(artifact("cdylib", "native", "/t/deps/native-3"))).toEqual([]);
  });

  it("skips lines that are not JSON", () => {
    expect(parseBenchExecutables("   Compiling foo\n")).toEqual([]);
  });
});

const benchmarkJson = JSON.stringify({
  group_id: "syphon/send_surface 1080p",
  function_id: null,
  value_str: null,
  throughput: null,
  full_id: "syphon/send_surface 1080p",
  directory_name: "syphon_send_surface 1080p",
  title: "syphon/send_surface 1080p",
});

const sampleJson = JSON.stringify({
  sampling_mode: "Linear",
  iters: [2, 4, 6],
  times: [60000, 100000, 150000],
});

describe("parseCriterionSample", () => {
  it("reads the id and the fastest sample's time per iteration in ms", () => {
    expect(parseCriterionSample(benchmarkJson, sampleJson)).toEqual({
      id: "syphon/send_surface 1080p",
      ms: 0.025,
    });
  });

  it("is undefined when the sample has no iterations", () => {
    expect(
      parseCriterionSample(benchmarkJson, JSON.stringify({ iters: [], times: [] })),
    ).toBeUndefined();
  });

  it("is undefined when iters and times differ in length", () => {
    expect(
      parseCriterionSample(benchmarkJson, JSON.stringify({ iters: [1, 2], times: [5] })),
    ).toBeUndefined();
  });

  it("is undefined when a value is not a number", () => {
    expect(
      parseCriterionSample(benchmarkJson, JSON.stringify({ iters: [1], times: ["5"] })),
    ).toBeUndefined();
  });

  it("is undefined when benchmark.json has no full_id", () => {
    expect(parseCriterionSample("{}", sampleJson)).toBeUndefined();
  });

  it("is undefined for broken JSON", () => {
    expect(parseCriterionSample("{", sampleJson)).toBeUndefined();
  });
});
