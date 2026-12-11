import { describe, expect, it } from "vitest";

import { exitCodeOf, formatSkippedRef, formatSummary } from "./summary.mts";

import type { PushSummary } from "./summary.mts";

const base: PushSummary = {
  baseSha: "0c1283b4b",
  cases: [],
  load: [5.31, 4.12, 6.04],
  logPath: "node_modules/.cache/bench-report/1.log",
  dirty: false,
  vitest: "ok",
  cargo: { kind: "skipped" },
};

const regressed = {
  name: "project-host/dispatch fader",
  outcome: "regressed",
  ratio: 1.41,
  headP50Ms: 0.17,
  baseP50Ms: 0.12,
  runs: 2,
  file: "a",
} as const;
const passed = {
  name: "kernel-state/fromDescription",
  outcome: "pass",
  ratio: 0.97,
  headP50Ms: 1,
  baseP50Ms: 1,
  runs: 1,
  file: "b",
} as const;
const fresh = {
  name: "polytrace/processFrame 320x180",
  outcome: "no-baseline",
  ratio: null,
  headP50Ms: 0.84,
  baseP50Ms: null,
  reason: "not in the base",
  file: "c",
} as const;
const broken = {
  name: "project-host/dispatch fader",
  outcome: "base-error",
  reason: "Failed to load url @project/a\n  at x",
  file: "d",
} as const;

describe("formatSummary", () => {
  it("lists each case and ends with the load and the log", () => {
    expect(formatSummary({ ...base, cases: [passed, fresh] })).toBe(
      [
        "pre-push bench: 2 cases (base 0c1283b4b)",
        "  ok   kernel-state/fromDescription  -3%",
        "  new  polytrace/processFrame 320x180  0.84ms (no baseline: not in the base)",
        "load 5.3 4.1 6.0   log: node_modules/.cache/bench-report/1.log",
      ].join("\n"),
    );
  });

  it("tells how to accept a regression after the load line", () => {
    const lines = formatSummary({ ...base, cases: [regressed] }).split("\n");
    expect(lines[1]).toBe("  FAIL project-host/dispatch fader  +41%  (0.12ms → 0.17ms)");
    expect(lines.slice(-3)).toEqual([
      "load 5.3 4.1 6.0   log: node_modules/.cache/bench-report/1.log",
      "→ push を止めました。意図した遅延なら commit message に trailer を足して push し直す:",
      "    Bench-Accept: project-host/dispatch fader",
    ]);
  });

  it("says when no bench touches the change", () => {
    expect(formatSummary(base).split("\n")[0]).toBe(
      "pre-push bench: no bench touches the change (base 0c1283b4b)",
    );
  });

  it("notes a dirty working tree", () => {
    expect(formatSummary({ ...base, dirty: true })).toContain(
      "working tree is dirty: the bench measured it, not the pushed commit",
    );
  });

  it("points to the log when vitest itself failed", () => {
    expect(formatSummary({ ...base, vitest: "failed" })).toContain(
      "vitest failed without a bench regression; see the log",
    );
  });

  it("says why cargo bench failed in the head and points to the log", () => {
    expect(
      formatSummary({ ...base, cargo: { kind: "failed", reason: "cpu exited with 101" } }),
    ).toContain("  cargo bench failed in the head (cpu exited with 101); see the log");
  });

  it("does not claim no bench touched the change when cargo bench failed", () => {
    expect(formatSummary({ ...base, cargo: { kind: "failed", reason: "x" } }).split("\n")[0]).toBe(
      "pre-push bench: 0 cases (base 0c1283b4b)",
    );
  });

  it("says nothing about cargo when it ran fine or did not run", () => {
    expect(formatSummary({ ...base, cargo: { kind: "ok" } })).not.toContain("cargo");
    expect(formatSummary(base)).not.toContain("cargo");
  });

  it("shows the first line of why a base failed to load, and says the push was stopped", () => {
    const lines = formatSummary({ ...base, cases: [broken], vitest: "failed" }).split("\n");
    expect(lines[1]).toBe(
      "  ERR  project-host/dispatch fader  base failed to load: Failed to load url @project/a",
    );
    expect(lines.at(-1)).toBe(
      "→ push を止めました。base の module が読めないか、base の native bench が build できず、比べられなかった case がある（SKIP_BENCH=1 で飛ばせる）",
    );
    expect(lines).not.toContain("  vitest failed without a bench regression; see the log");
    expect(lines.join("\n")).not.toContain("Bench-Accept");
  });

  it("marks an accepted regression", () => {
    expect(formatSummary({ ...base, cases: [{ ...regressed, outcome: "accepted" }] })).toContain(
      "  acc  project-host/dispatch fader  +41%  (Bench-Accept)",
    );
  });
});

describe("exitCodeOf", () => {
  it("is 0 without regressions", () => {
    expect(exitCodeOf({ ...base, cases: [passed, fresh] })).toBe(0);
  });

  it("is 1 on a regression", () => {
    expect(exitCodeOf({ ...base, cases: [regressed] })).toBe(1);
  });

  it("is 1 when a base failed to load, whatever vitest says", () => {
    expect(exitCodeOf({ ...base, cases: [passed, broken] })).toBe(1);
  });

  it("is 1 when cargo bench failed in the head", () => {
    expect(exitCodeOf({ ...base, cases: [passed], cargo: { kind: "failed", reason: "x" } })).toBe(
      1,
    );
  });

  it("is 1 when vitest failed", () => {
    expect(exitCodeOf({ ...base, vitest: "failed" })).toBe(1);
  });
});

describe("formatSkippedRef", () => {
  it("says the ref was not measured because it is not the checked-out HEAD", () => {
    expect(
      formatSkippedRef({
        localRef: "refs/heads/other",
        localSha: "b".repeat(40),
        remoteRef: "refs/heads/other",
        remoteSha: "0".repeat(40),
      }),
    ).toBe(
      "pre-push bench: skipped refs/heads/other (bbbbbbbbb is not the checked-out HEAD, and the bench measures the working tree)",
    );
  });
});
