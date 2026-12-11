import { existsSync } from "node:fs";

import { TestRunner, inject } from "vitest";

import {
  baseErrorMessage,
  compareLatencyMs,
  confirmRegression,
  decideOutcome,
  failureMessage,
  parseAcceptList,
} from "./ab-outcome";

import type { AbOutcome, AbRound, Decided } from "./ab-outcome";
import type { Bench, BenchFn, RunnerTestCase } from "vitest";

declare module "vitest" {
  interface ProvidedContext {
    /** Absolute root of the working tree the bench runs in. */
    readonly benchHeadRoot: string;
    /** Absolute root of the merge-base checkout; empty measures the head only. */
    readonly benchBaseRoot: string;
    /** Comma-separated `Bench-Accept` names. */
    readonly benchAccept: string;
  }
}

export type AbBenchCase<M> = {
  /** Stable id; `Bench-Accept: <name>` lets this case regress. */
  readonly name: string;
  /** The measured module as a value import, so `vitest bench --changed` sees the edge. */
  readonly head: M;
  /** Repo-relative path of `head`, loaded again from the base checkout. */
  readonly path: string;
  readonly setup: (mod: NoInfer<M>) => BenchFn;
  readonly delta?: number;
};

const DEFAULT_DELTA = 0.15;
const ROUNDS = 4;
const ROUND_OPTIONS = { time: 150, warmupTime: 30 };
const HEAD_ONLY_OPTIONS = { time: 500, warmupTime: 100 };

const joinRoot = (root: string, path: string): string => `${root.replace(/\/$/, "")}/${path}`;

const importAt = async (root: string, path: string): Promise<unknown> =>
  import(/* @vite-ignore */ joinRoot(root, path));

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : JSON.stringify(error);

type Loaded<M> =
  | { readonly kind: "loaded"; readonly mod: M }
  | { readonly kind: "unloadable"; readonly reason: string };

// Untyped on purpose: the base may differ in shape, and setup throwing on it means "no baseline".
const importBase = async <M>(root: string, path: string): Promise<Loaded<M>> => {
  try {
    return { kind: "loaded", mod: await import(/* @vite-ignore */ joinRoot(root, path)) };
  } catch (error) {
    return { kind: "unloadable", reason: describeError(error) };
  }
};

type Prepared =
  | { readonly kind: "ready"; readonly fn: BenchFn }
  | { readonly kind: "no-baseline"; readonly reason: string }
  | { readonly kind: "unloadable"; readonly reason: string };

const setupBase = <M>(spec: AbBenchCase<M>, mod: M): Prepared => {
  try {
    return { kind: "ready", fn: spec.setup(mod) };
  } catch (error) {
    return { kind: "no-baseline", reason: `setup failed on the base: ${describeError(error)}` };
  }
};

const prepareBase = async <M>(root: string, spec: AbBenchCase<M>): Promise<Prepared> => {
  if (!existsSync(joinRoot(root, spec.path)))
    return { kind: "no-baseline", reason: `${spec.path} is not in the base` };
  const loaded = await importBase<M>(root, spec.path);
  switch (loaded.kind) {
    case "loaded":
      return setupBase(spec, loaded.mod);
    case "unloadable":
      return loaded;
    default: {
      const _exhaustive: never = loaded;
      throw new Error(`unhandled base module: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

const assertPathIsHead = async <M>(spec: AbBenchCase<M>): Promise<void> => {
  if ((await importAt(inject("benchHeadRoot"), spec.path)) === spec.head) return;
  throw new Error(`bench ${spec.name}: path "${spec.path}" is not the module passed as head`);
};

// The first of a compare runs ~3% slower, so rounds alternate which side goes first.
const runRound = async (
  bench: Bench,
  round: number,
  head: BenchFn,
  base: BenchFn,
): Promise<AbRound> => {
  const store =
    round % 2 === 0
      ? await bench.compare(bench("head", head), bench("base", base), ROUND_OPTIONS)
      : await bench.compare(bench("base", base), bench("head", head), ROUND_OPTIONS);
  return {
    headP50Ms: compareLatencyMs(store.get("head")),
    baseP50Ms: compareLatencyMs(store.get("base")),
  };
};

// Recursion instead of a reassigned accumulator: the rounds run one after another, never in parallel.
const runRounds = async (
  bench: Bench,
  head: BenchFn,
  base: BenchFn,
  done: readonly AbRound[] = [],
): Promise<readonly AbRound[]> => {
  if (done.length === ROUNDS) return done;
  return runRounds(bench, head, base, [...done, await runRound(bench, done.length, head, base)]);
};

type CompareInput = {
  readonly name: string;
  readonly delta: number;
  readonly accepted: ReadonlySet<string>;
};

const compareOnce = async (
  bench: Bench,
  head: BenchFn,
  base: BenchFn,
  input: CompareInput,
): Promise<Decided> => decideOutcome({ ...input, rounds: await runRounds(bench, head, base) });

// One noisy run must not fail a push, so a regression is measured again; a pass is not.
const compare = async (
  bench: Bench,
  head: BenchFn,
  base: BenchFn,
  input: CompareInput,
): Promise<Decided> => {
  const first = await compareOnce(bench, head, base, input);
  switch (first.kind) {
    case "regressed":
      return confirmRegression(first, await compareOnce(bench, head, base, input));
    case "pass":
    case "accepted":
      return first;
    default: {
      const _exhaustive: never = first.kind;
      throw new Error(`unhandled outcome: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

const measureHead = async (bench: Bench, head: BenchFn): Promise<number> =>
  compareLatencyMs(await bench("head", head).run(HEAD_ONLY_OPTIONS));

const measure = async <M>(
  bench: Bench,
  spec: AbBenchCase<M>,
  head: BenchFn,
): Promise<AbOutcome> => {
  const baseRoot = inject("benchBaseRoot");
  if (baseRoot === "")
    return { kind: "head-only", name: spec.name, headP50Ms: await measureHead(bench, head) };

  const base = await prepareBase(baseRoot, spec);
  switch (base.kind) {
    case "no-baseline":
      return {
        kind: "no-baseline",
        name: spec.name,
        headP50Ms: await measureHead(bench, head),
        reason: base.reason,
      };
    case "unloadable":
      return { kind: "base-error", name: spec.name, reason: base.reason };
    case "ready":
      return compare(bench, head, base.fn, {
        name: spec.name,
        delta: spec.delta ?? DEFAULT_DELTA,
        accepted: parseAcceptList(inject("benchAccept")),
      });
    default: {
      const _exhaustive: never = base;
      throw new Error(`unhandled base: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

// The pre-push reporter reads the outcome from the test's meta.
const record = (name: string, outcome: AbOutcome): void => {
  const task = TestRunner.getCurrentTest<RunnerTestCase | undefined>();
  if (task === undefined) throw new Error(`bench ${name}: abBench must run inside a test`);
  task.meta.abBench = outcome;
};

const settle = (outcome: AbOutcome): AbOutcome => {
  record(outcome.name, outcome);
  switch (outcome.kind) {
    case "regressed":
      throw new Error(failureMessage(outcome));
    case "base-error":
      throw new Error(baseErrorMessage(outcome));
    case "pass":
    case "accepted":
    case "no-baseline":
    case "head-only":
      return outcome;
    default: {
      const _exhaustive: never = outcome;
      throw new Error(`unhandled outcome: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

/**
 * Times `setup(head)` against `setup` of the same `path` under the base checkout.
 * Throws (fails the test) when the head regressed past `delta` and is not accepted, or when the base module exists but fails to import.
 */
export const abBench = async <M>(bench: Bench, spec: AbBenchCase<M>): Promise<AbOutcome> => {
  await assertPathIsHead(spec);
  return settle(await measure(bench, spec, spec.setup(spec.head)));
};
