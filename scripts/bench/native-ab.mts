import {
  confirmRegression,
  decideOutcome,
  medianOf,
  reportLineOf,
} from "@napolab/texture-bridge-bench/ab-outcome";

import type { AbOutcome, AbRound, ReportLine } from "@napolab/texture-bridge-bench/ab-outcome";

/** One benchmark of one side in one round. */
export type NativeMeasurement = {
  /** The `[[bench]]` target (`benches/<target>.rs`). */
  readonly target: string;
  readonly id: string;
  /** The fastest sample's time per iteration (see parseCriterionSample). */
  readonly ms: number;
};

/** What the base checkout gave for one bench target. */
export type BaseTarget =
  | { readonly kind: "measured" }
  /** The base has no such target (or no benches at all): its cases are new. */
  | { readonly kind: "absent"; readonly reason: string }
  /** The base has the target but it failed to build or run: its cases were not compared. */
  | { readonly kind: "failed"; readonly reason: string };

export type NativeCase = { readonly target: string; readonly outcome: AbOutcome };

const DEFAULT_DELTA = 0.15;

// From A/A runs (see .claude/rules/bench.md): the GPU shares the window server with the desktop, and
// the round trip also waits on a Syphon / Spout notification thread.
const DELTAS: Readonly<Record<string, number>> = { cpu: DEFAULT_DELTA, gpu: 0.3, round_trip: 1 };

/** How much slower the head may be before a case of `target` regresses. */
export const deltaForTarget = (target: string): number => DELTAS[target] ?? DEFAULT_DELTA;

type DecideNativeInput = {
  /** Each round's head measurements; the first round decides which cases there are. */
  readonly headRounds: readonly (readonly NativeMeasurement[])[];
  readonly baseRounds: readonly (readonly NativeMeasurement[])[];
  /** Targets missing from the map are absent from the base. */
  readonly baseTargets: ReadonlyMap<string, BaseTarget>;
  readonly accepted: ReadonlySet<string>;
};

/** Each round's fastest-sample time of `id` (undefined where a round lacks it). */
const fastestTimesOf = (
  rounds: readonly (readonly NativeMeasurement[])[],
  id: string,
): readonly (number | undefined)[] =>
  rounds.map((round) => round.find((measurement) => measurement.id === id)?.ms);

const pairRounds = (
  head: readonly (number | undefined)[],
  base: readonly (number | undefined)[],
): readonly AbRound[] =>
  // AbRound's field names come from the JS side; here they hold the fastest-sample times.
  head.flatMap((headMs, index) => {
    const baseMs = base[index];
    if (headMs === undefined || baseMs === undefined) return [];
    return [{ headP50Ms: headMs, baseP50Ms: baseMs }];
  });

/** The head's typical fastest-sample time across rounds, for a case with nothing to compare. */
const typicalHeadMs = (head: readonly (number | undefined)[]): number =>
  medianOf(head.filter((ms) => ms !== undefined));

const decideCase = (
  first: NativeMeasurement,
  { headRounds, baseRounds, baseTargets, accepted }: DecideNativeInput,
): AbOutcome => {
  const name = first.id;
  const head = fastestTimesOf(headRounds, name);
  const base = baseTargets.get(first.target) ?? {
    kind: "absent",
    reason: `the base has no bench target ${first.target}`,
  };
  switch (base.kind) {
    case "absent":
      return { kind: "no-baseline", name, headP50Ms: typicalHeadMs(head), reason: base.reason };
    case "failed":
      return { kind: "base-error", name, reason: base.reason };
    case "measured": {
      const rounds = pairRounds(head, fastestTimesOf(baseRounds, name));
      if (rounds.length === 0)
        return {
          kind: "no-baseline",
          name,
          headP50Ms: typicalHeadMs(head),
          reason: "not in the base",
        };
      return decideOutcome({ name, rounds, delta: deltaForTarget(first.target), accepted });
    }
    default: {
      const _exhaustive: never = base;
      throw new Error(`unhandled base target: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

/** Compares each case of the head's first round against the base, the way abBench does for JS. */
export const decideNative = (input: DecideNativeInput): readonly NativeCase[] =>
  (input.headRounds[0] ?? []).map((first) => ({
    target: first.target,
    outcome: decideCase(first, input),
  }));

/** Targets to measure again: one noisy run must not fail a push. */
export const regressedTargets = (cases: readonly NativeCase[]): readonly string[] => [
  ...new Set(cases.filter((c) => c.outcome.kind === "regressed").map((c) => c.target)),
];

const confirmCase = (first: NativeCase, second: readonly NativeCase[]): NativeCase => {
  if (first.outcome.kind !== "regressed") return first;
  const again = second.find((c) => c.outcome.name === first.outcome.name)?.outcome;
  switch (again?.kind) {
    case "pass":
    case "regressed":
    case "accepted":
      return { target: first.target, outcome: confirmRegression(first.outcome, again) };
    case "no-baseline":
    case "base-error":
    case "head-only":
    case undefined:
      return first;
    default: {
      const _exhaustive: never = again;
      throw new Error(`unhandled outcome: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

/** A regression stands only when the second run saw it too. */
export const confirmNative = (
  first: readonly NativeCase[],
  second: readonly NativeCase[],
): readonly NativeCase[] => first.map((c) => confirmCase(c, second));

export const nativeReportLines = (cases: readonly NativeCase[]): readonly ReportLine[] =>
  cases.map((c) => reportLineOf(c.outcome, `packages/native/benches/${c.target}.rs`));
