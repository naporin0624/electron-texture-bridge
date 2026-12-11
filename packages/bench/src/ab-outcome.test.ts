import { describe, expect, it } from "vitest";

import {
  baseErrorMessage,
  compareLatencyMs,
  confirmRegression,
  decideOutcome,
  failureMessage,
  formatMs,
  formatPercent,
  medianOf,
  parseAcceptList,
} from "./ab-outcome";

describe("medianOf", () => {
  it("takes the middle of an odd count", () => {
    expect(medianOf([3, 1, 2])).toBe(2);
  });

  it("averages the two middles of an even count", () => {
    expect(medianOf([1.4, 1.0, 1.1, 1.2])).toBeCloseTo(1.15);
  });

  it("is not moved by one outlier round", () => {
    expect(medianOf([1.01, 0.99, 1.0, 3.0])).toBeCloseTo(1.005);
  });
});

describe("parseAcceptList", () => {
  it("is empty without the env", () => {
    expect(parseAcceptList(undefined).size).toBe(0);
  });

  it("splits on commas and trims each name", () => {
    expect([...parseAcceptList(" a/b x , c ,,")]).toEqual(["a/b x", "c"]);
  });
});

const rounds = [
  { headP50Ms: 1.2, baseP50Ms: 1.0 },
  { headP50Ms: 1.25, baseP50Ms: 1.0 },
  { headP50Ms: 1.3, baseP50Ms: 1.0 },
];

describe("decideOutcome", () => {
  it("passes within the delta", () => {
    const outcome = decideOutcome({
      name: "x",
      rounds: [{ headP50Ms: 1.1, baseP50Ms: 1.0 }],
      delta: 0.15,
      accepted: new Set(),
    });
    expect(outcome).toEqual({
      kind: "pass",
      name: "x",
      ratio: 1.1,
      headP50Ms: 1.1,
      baseP50Ms: 1.0,
      runs: 1,
    });
  });

  it("regresses past the delta on the median ratio", () => {
    expect(decideOutcome({ name: "x", rounds, delta: 0.15, accepted: new Set() })).toEqual({
      kind: "regressed",
      name: "x",
      ratio: 1.25,
      headP50Ms: 1.25,
      baseP50Ms: 1.0,
      runs: 1,
    });
  });

  it("accepts a regression named in the accept list", () => {
    expect(decideOutcome({ name: "x", rounds, delta: 0.15, accepted: new Set(["x"]) }).kind).toBe(
      "accepted",
    );
  });

  it("passes a faster head", () => {
    expect(
      decideOutcome({
        name: "x",
        rounds: [{ headP50Ms: 0.5, baseP50Ms: 1.0 }],
        delta: 0.15,
        accepted: new Set(),
      }).kind,
    ).toBe("pass");
  });
});

const decided = (kind: "pass" | "regressed" | "accepted", ratio: number) =>
  ({ kind, name: "x", ratio, headP50Ms: ratio, baseP50Ms: 1, runs: 1 }) as const;

describe("confirmRegression", () => {
  it("passes when the second run is within the delta, reporting the second run", () => {
    expect(confirmRegression(decided("regressed", 1.194), decided("pass", 0.99))).toEqual({
      ...decided("pass", 0.99),
      runs: 2,
    });
  });

  it("regresses only when the second run also exceeds the delta, reporting the smaller ratio", () => {
    expect(confirmRegression(decided("regressed", 1.4), decided("regressed", 1.3))).toEqual({
      ...decided("regressed", 1.3),
      runs: 2,
    });
    expect(confirmRegression(decided("regressed", 1.3), decided("regressed", 1.4))).toEqual({
      ...decided("regressed", 1.3),
      runs: 2,
    });
  });
});

describe("formatMs", () => {
  it("keeps three significant digits for sub-microsecond medians", () => {
    expect(formatMs(0.007352588)).toBe("0.00735ms");
    expect(formatMs(1.23456)).toBe("1.23ms");
  });
});

describe("formatPercent", () => {
  it("signs the change", () => {
    expect(formatPercent(1.413)).toBe("+41%");
    expect(formatPercent(0.97)).toBe("-3%");
  });
});

describe("failureMessage", () => {
  it("names the bench, the change and both medians", () => {
    expect(
      failureMessage({
        kind: "regressed",
        name: "kernel-state/fromDescription",
        ratio: 1.413,
        headP50Ms: 0.1695,
        baseP50Ms: 0.12,
        runs: 2,
      }),
    ).toBe(
      'bench regressed: kernel-state/fromDescription +41% (base 0.12ms → head 0.17ms); if intended, add the commit trailer "Bench-Accept: kernel-state/fromDescription"',
    );
  });
});

describe("baseErrorMessage", () => {
  it("names the bench and why its base did not load", () => {
    expect(
      baseErrorMessage({
        kind: "base-error",
        name: "project-host/dispatch fader",
        reason: "Failed to load url @project/a",
      }),
    ).toBe(
      "bench could not load the base: project-host/dispatch fader (Failed to load url @project/a); the case was not compared",
    );
  });
});

describe("compareLatencyMs", () => {
  it("compares the median latency, not the mean that one GC pause moves", () => {
    const task = { latency: { p50: 0.12, mean: 0.9 } };
    expect(compareLatencyMs(task)).toBe(0.12);
  });
});
