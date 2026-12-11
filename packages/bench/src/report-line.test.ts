import { describe, expect, it } from "vitest";

import { formatReportLine, parseReportLine, reportLineOf } from "./ab-outcome";

describe("formatReportLine", () => {
  it("writes a compared outcome as one JSON line", () => {
    const line = formatReportLine(
      reportLineOf(
        { kind: "pass", name: "x", ratio: 1.02, headP50Ms: 0.51, baseP50Ms: 0.5, runs: 1 },
        "src/a.bench.ts",
      ),
    );
    expect(line).toBe(
      '{"name":"x","outcome":"pass","ratio":1.02,"headP50Ms":0.51,"baseP50Ms":0.5,"runs":1,"file":"src/a.bench.ts"}\n',
    );
  });

  it("writes null for the base of a head-only outcome", () => {
    const line = formatReportLine(
      reportLineOf({ kind: "head-only", name: "x", headP50Ms: 0.5 }, "src/a.bench.ts"),
    );
    expect(JSON.parse(line)).toEqual({
      name: "x",
      outcome: "head-only",
      ratio: null,
      headP50Ms: 0.5,
      baseP50Ms: null,
      file: "src/a.bench.ts",
    });
  });

  it("writes null for the base of a no-baseline outcome, with the reason", () => {
    const line = formatReportLine(
      reportLineOf({ kind: "no-baseline", name: "x", headP50Ms: 0.5, reason: "gone" }, "f"),
    );
    expect(JSON.parse(line)).toMatchObject({
      outcome: "no-baseline",
      ratio: null,
      baseP50Ms: null,
      reason: "gone",
    });
  });

  it("writes the reason of a base that failed to load", () => {
    const line = formatReportLine(
      reportLineOf({ kind: "base-error", name: "x", reason: "Failed to load url @project/a" }, "f"),
    );
    expect(JSON.parse(line)).toEqual({
      name: "x",
      outcome: "base-error",
      reason: "Failed to load url @project/a",
      file: "f",
    });
  });
});

describe("parseReportLine", () => {
  it("reads back what formatReportLine wrote", () => {
    const line = reportLineOf(
      { kind: "regressed", name: "x", ratio: 1.3, headP50Ms: 1.3, baseP50Ms: 1, runs: 2 },
      "f",
    );
    expect(parseReportLine(formatReportLine(line).trim())).toEqual(line);
  });

  it("reads back a no-baseline and a base-error line with their reasons", () => {
    const missing = reportLineOf(
      { kind: "no-baseline", name: "x", headP50Ms: 0.5, reason: "gone" },
      "f",
    );
    const broken = reportLineOf(
      { kind: "base-error", name: "y", reason: "Failed to load url" },
      "f",
    );
    expect(parseReportLine(formatReportLine(missing).trim())).toEqual(missing);
    expect(parseReportLine(formatReportLine(broken).trim())).toEqual(broken);
  });

  it("returns undefined for a line that is not a report", () => {
    expect(parseReportLine('{"name":1}')).toBeUndefined();
    expect(parseReportLine("not json")).toBeUndefined();
    expect(
      parseReportLine(
        '{"name":"x","outcome":"weird","ratio":null,"headP50Ms":1,"baseP50Ms":null,"file":"f"}',
      ),
    ).toBeUndefined();
  });
});
