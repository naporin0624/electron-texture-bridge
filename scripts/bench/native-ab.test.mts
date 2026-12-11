import { describe, expect, it } from "vitest";

import {
  confirmNative,
  decideNative,
  deltaForTarget,
  nativeReportLines,
  regressedTargets,
} from "./native-ab.mts";

import type { BaseTarget, NativeCase, NativeMeasurement } from "./native-ab.mts";

const m = (target: string, id: string, ms: number): NativeMeasurement => ({ target, id, ms });

/** Four rounds in which every head median is `ratio` times the base. */
const rounds = (target: string, id: string, ratio: number) => ({
  headRounds: [1, 1, 1, 1].map((ms) => [m(target, id, ms * ratio)]),
  baseRounds: [1, 1, 1, 1].map((ms) => [m(target, id, ms)]),
});

const measured: ReadonlyMap<string, BaseTarget> = new Map([
  ["cpu", { kind: "measured" }],
  ["gpu", { kind: "measured" }],
]);

const none: ReadonlySet<string> = new Set();

describe("deltaForTarget", () => {
  it("uses the JS default for the GPU-free benches", () => {
    expect(deltaForTarget("cpu")).toBe(0.15);
  });

  it("allows the GPU benches more noise, and the round trip the most", () => {
    expect(deltaForTarget("gpu")).toBeGreaterThan(deltaForTarget("cpu"));
    expect(deltaForTarget("round_trip")).toBeGreaterThan(deltaForTarget("gpu"));
  });

  it("uses the default for a target it does not know", () => {
    expect(deltaForTarget("other")).toBe(0.15);
  });
});

describe("decideNative", () => {
  it("passes a case within the delta", () => {
    const [only] = decideNative({
      ...rounds("cpu", "a", 1.1),
      baseTargets: measured,
      accepted: none,
    });
    expect(only).toEqual({
      target: "cpu",
      outcome: { kind: "pass", name: "a", ratio: 1.1, headP50Ms: 1.1, baseP50Ms: 1, runs: 1 },
    });
  });

  it("fails a GPU-free case past 15%", () => {
    const [only] = decideNative({
      ...rounds("cpu", "a", 1.2),
      baseTargets: measured,
      accepted: none,
    });
    expect(only?.outcome.kind).toBe("regressed");
  });

  it("passes a GPU case inside the GPU delta that the CPU delta would fail", () => {
    const ratio = 1 + deltaForTarget("gpu") - 0.01;
    const [only] = decideNative({
      ...rounds("gpu", "a", ratio),
      baseTargets: measured,
      accepted: none,
    });
    expect(only?.outcome.kind).toBe("pass");
  });

  it("compares the median of the per-round ratios", () => {
    const [only] = decideNative({
      headRounds: [1.0, 1.05, 3, 1.1].map((ms) => [m("cpu", "a", ms)]),
      baseRounds: [1, 1, 1, 1].map((ms) => [m("cpu", "a", ms)]),
      baseTargets: measured,
      accepted: none,
    });
    expect(only?.outcome.kind).toBe("pass");
    expect(only?.outcome).toHaveProperty("ratio", expect.closeTo(1.075));
  });

  it("accepts a regression named by Bench-Accept", () => {
    const [only] = decideNative({
      ...rounds("cpu", "a", 2),
      baseTargets: measured,
      accepted: new Set(["a"]),
    });
    expect(only?.outcome.kind).toBe("accepted");
  });

  it("reports no-baseline for every case of a target the base does not have", () => {
    const [only] = decideNative({
      headRounds: [[m("gpu", "a", 2)], [m("gpu", "a", 4)]],
      baseRounds: [[], []],
      baseTargets: new Map(),
      accepted: none,
    });
    expect(only).toEqual({
      target: "gpu",
      outcome: {
        kind: "no-baseline",
        name: "a",
        headP50Ms: 3,
        reason: "the base has no bench target gpu",
      },
    });
  });

  it("passes on the reason the base has no benches at all", () => {
    const [only] = decideNative({
      headRounds: [[m("cpu", "a", 1)]],
      baseRounds: [[]],
      baseTargets: new Map([["cpu", { kind: "absent", reason: "no packages/native/benches" }]]),
      accepted: none,
    });
    expect(only?.outcome).toMatchObject({
      kind: "no-baseline",
      reason: "no packages/native/benches",
    });
  });

  it("reports no-baseline for a case the base target does not measure", () => {
    const [, added] = decideNative({
      headRounds: [[m("cpu", "a", 1), m("cpu", "b", 1)]],
      baseRounds: [[m("cpu", "a", 1)]],
      baseTargets: measured,
      accepted: none,
    });
    expect(added?.outcome).toMatchObject({
      kind: "no-baseline",
      name: "b",
      reason: "not in the base",
    });
  });

  it("reports base-error for every case of a target the base failed to build or run", () => {
    const [only] = decideNative({
      headRounds: [[m("cpu", "a", 1)]],
      baseRounds: [[]],
      baseTargets: new Map([["cpu", { kind: "failed", reason: "cargo bench --no-run failed" }]]),
      accepted: none,
    });
    expect(only).toEqual({
      target: "cpu",
      outcome: { kind: "base-error", name: "a", reason: "cargo bench --no-run failed" },
    });
  });

  it("keeps the order of the head's first round", () => {
    const cases = decideNative({
      headRounds: [[m("gpu", "z", 1), m("cpu", "a", 1)]],
      baseRounds: [[m("cpu", "a", 1), m("gpu", "z", 1)]],
      baseTargets: measured,
      accepted: none,
    });
    expect(cases.map((c) => c.outcome.name)).toEqual(["z", "a"]);
  });
});

const regressed = (name: string, ratio: number): NativeCase => ({
  target: "cpu",
  outcome: { kind: "regressed", name, ratio, headP50Ms: ratio, baseP50Ms: 1, runs: 1 },
});

describe("regressedTargets", () => {
  it("lists each target with a regression once", () => {
    const pass: NativeCase = {
      target: "gpu",
      outcome: { kind: "pass", name: "p", ratio: 1, headP50Ms: 1, baseP50Ms: 1, runs: 1 },
    };
    expect(regressedTargets([regressed("a", 2), regressed("b", 2), pass])).toEqual(["cpu"]);
  });
});

describe("confirmNative", () => {
  it("keeps the smaller ratio when both runs regressed", () => {
    expect(confirmNative([regressed("a", 1.5)], [regressed("a", 1.3)])).toEqual([
      { ...regressed("a", 1.3), outcome: { ...regressed("a", 1.3).outcome, runs: 2 } },
    ]);
  });

  it("passes a regression the second run did not see", () => {
    const pass: NativeCase = {
      target: "cpu",
      outcome: { kind: "pass", name: "a", ratio: 1.02, headP50Ms: 1, baseP50Ms: 1, runs: 1 },
    };
    expect(confirmNative([regressed("a", 1.5)], [pass])).toEqual([
      { ...pass, outcome: { ...pass.outcome, runs: 2 } },
    ]);
  });

  it("leaves a case that did not regress as it was", () => {
    const fresh: NativeCase = {
      target: "cpu",
      outcome: { kind: "no-baseline", name: "n", headP50Ms: 1, reason: "not in the base" },
    };
    expect(confirmNative([fresh], [])).toEqual([fresh]);
  });

  it("keeps the first regression when the second run lost the case", () => {
    expect(confirmNative([regressed("a", 1.5)], [])).toEqual([regressed("a", 1.5)]);
  });
});

describe("nativeReportLines", () => {
  it("points each line at its bench file", () => {
    expect(nativeReportLines([regressed("a", 2)])).toEqual([
      {
        name: "a",
        outcome: "regressed",
        ratio: 2,
        headP50Ms: 2,
        baseP50Ms: 1,
        runs: 1,
        file: "packages/native/benches/cpu.rs",
      },
    ]);
  });
});
