import { z } from "zod";

const comparedLineSchema = z.object({
  name: z.string(),
  outcome: z.enum(["pass", "regressed", "accepted"]),
  ratio: z.number(),
  headP50Ms: z.number(),
  baseP50Ms: z.number(),
  runs: z.union([z.literal(1), z.literal(2)]),
  file: z.string(),
});

const noBaselineLineSchema = z.object({
  name: z.string(),
  outcome: z.literal("no-baseline"),
  ratio: z.null(),
  headP50Ms: z.number(),
  baseP50Ms: z.null(),
  reason: z.string(),
  file: z.string(),
});

const baseErrorLineSchema = z.object({
  name: z.string(),
  outcome: z.literal("base-error"),
  reason: z.string(),
  file: z.string(),
});

const headOnlyLineSchema = z.object({
  name: z.string(),
  outcome: z.literal("head-only"),
  ratio: z.null(),
  headP50Ms: z.number(),
  baseP50Ms: z.null(),
  file: z.string(),
});

const reportLineSchema = z.union([
  comparedLineSchema,
  noBaselineLineSchema,
  baseErrorLineSchema,
  headOnlyLineSchema,
]);

/** One bench case as the A/B helper appends it to `BENCH_REPORT` (JSON Lines). */
export type ReportLine = z.infer<typeof reportLineSchema>;

export const formatReportLine = (line: ReportLine): string => `${JSON.stringify(line)}\n`;

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export const parseReportLine = (text: string): ReportLine | undefined => {
  const parsed = reportLineSchema.safeParse(parseJson(text));
  return parsed.success ? parsed.data : undefined;
};

declare module "vitest" {
  interface TaskMeta {
    /** Set by abBench; the pre-push reporter writes it to the report. */
    abBench?: AbOutcome;
  }
}

export type Compared = {
  readonly name: string;
  readonly ratio: number;
  readonly headP50Ms: number;
  readonly baseP50Ms: number;
  /** 2 when a first run past the delta was measured again before deciding. */
  readonly runs: 1 | 2;
};

export type AbOutcome =
  | (Compared & { readonly kind: "pass" })
  | (Compared & { readonly kind: "regressed" })
  | (Compared & { readonly kind: "accepted" })
  /** The module is not in the base, or the base module has another shape. */
  | {
      readonly kind: "no-baseline";
      readonly name: string;
      readonly headP50Ms: number;
      readonly reason: string;
    }
  /** The module is in the base but failed to import, so the case was not compared. */
  | { readonly kind: "base-error"; readonly name: string; readonly reason: string }
  | { readonly kind: "head-only"; readonly name: string; readonly headP50Ms: number };

/** The value a side is compared by: its median latency (ms), which a GC pause moves less than the mean. */
export const compareLatencyMs = (task: { readonly latency: { readonly p50: number } }): number =>
  task.latency.p50;

export type AbRound = { readonly headP50Ms: number; readonly baseP50Ms: number };

export const medianOf = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? Number.NaN;
  if (sorted.length % 2 === 1) return upper;
  return ((sorted[mid - 1] ?? Number.NaN) + upper) / 2;
};

export const parseAcceptList = (raw: string | undefined): ReadonlySet<string> =>
  new Set(
    (raw ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== ""),
  );

type DecideInput = {
  readonly name: string;
  readonly rounds: readonly AbRound[];
  readonly delta: number;
  readonly accepted: ReadonlySet<string>;
};

export type Decided = Compared & { readonly kind: "pass" | "regressed" | "accepted" };

export const decideOutcome = ({ name, rounds, delta, accepted }: DecideInput): Decided => {
  const compared: Compared = {
    name,
    ratio: medianOf(rounds.map((round) => round.headP50Ms / round.baseP50Ms)),
    headP50Ms: medianOf(rounds.map((round) => round.headP50Ms)),
    baseP50Ms: medianOf(rounds.map((round) => round.baseP50Ms)),
    runs: 1,
  };
  if (compared.ratio <= 1 + delta) return { kind: "pass", ...compared };
  return accepted.has(name)
    ? { kind: "accepted", ...compared }
    : { kind: "regressed", ...compared };
};

// A failure claims the smaller ratio: noise only inflates one, so it is the regression both runs saw.
export const confirmRegression = (first: Decided, second: Decided): Decided => {
  switch (second.kind) {
    case "regressed":
      return { ...(second.ratio <= first.ratio ? second : first), runs: 2 };
    case "pass":
    case "accepted":
      return { ...second, runs: 2 };
    default: {
      const _exhaustive: never = second.kind;
      throw new Error(`unhandled outcome: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

export const formatPercent = (ratio: number): string => {
  const percent = Math.round((ratio - 1) * 100);
  return percent >= 0 ? `+${percent}%` : `${percent}%`;
};

export const formatMs = (ms: number): string => `${parseFloat(ms.toPrecision(3))}ms`;

export const failureMessage = (
  outcome: Extract<AbOutcome, { readonly kind: "regressed" }>,
): string =>
  `bench regressed: ${outcome.name} ${formatPercent(outcome.ratio)} (base ${formatMs(outcome.baseP50Ms)} → head ${formatMs(outcome.headP50Ms)}); if intended, add the commit trailer "Bench-Accept: ${outcome.name}"`;

export const baseErrorMessage = (
  outcome: Extract<AbOutcome, { readonly kind: "base-error" }>,
): string =>
  `bench could not load the base: ${outcome.name} (${outcome.reason}); the case was not compared`;

const comparedLine = (
  outcome: Compared,
  kind: "pass" | "regressed" | "accepted",
  file: string,
): ReportLine => ({
  name: outcome.name,
  outcome: kind,
  ratio: outcome.ratio,
  headP50Ms: outcome.headP50Ms,
  baseP50Ms: outcome.baseP50Ms,
  runs: outcome.runs,
  file,
});

export const reportLineOf = (outcome: AbOutcome, file: string): ReportLine => {
  switch (outcome.kind) {
    case "pass":
    case "regressed":
    case "accepted":
      return comparedLine(outcome, outcome.kind, file);
    case "no-baseline":
      return {
        name: outcome.name,
        outcome: outcome.kind,
        ratio: null,
        headP50Ms: outcome.headP50Ms,
        baseP50Ms: null,
        reason: outcome.reason,
        file,
      };
    case "base-error":
      return { name: outcome.name, outcome: outcome.kind, reason: outcome.reason, file };
    case "head-only":
      return {
        name: outcome.name,
        outcome: outcome.kind,
        ratio: null,
        headP50Ms: outcome.headP50Ms,
        baseP50Ms: null,
        file,
      };
    default: {
      const _exhaustive: never = outcome;
      throw new Error(`unhandled outcome: ${JSON.stringify(_exhaustive)}`);
    }
  }
};
