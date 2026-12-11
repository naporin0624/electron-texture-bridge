import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";

import { parseBenchExecutables, parseCriterionSample } from "./criterion.mts";
import { childEnv } from "./git.mts";
import { confirmNative, decideNative, nativeReportLines, regressedTargets } from "./native-ab.mts";
import { firstRoundStatus, headBuildStatus, targetRunStatus } from "./native-run.mts";

import type { ReportLine } from "@napolab/texture-bridge-bench/ab-outcome";
import type { BenchExecutable } from "./criterion.mts";
import type { BaseTarget, NativeCase, NativeMeasurement } from "./native-ab.mts";
import type { RunStatus } from "./native-run.mts";

const ROUNDS = 4;

// Short runs, several times, alternating sides: a drift of the machine lands on both sides instead of one.
// The bootstrap is not used (the hook reads sample.json), so it resamples little.
const CRITERION_ARGS = [
  "--bench",
  "--noplot",
  "--warm-up-time",
  "0.3",
  "--measurement-time",
  "0.5",
  "--sample-size",
  "20",
  "--nresamples",
  "1000",
];

// Not tracked: the base checkout needs the SDKs the head was built with.
const VENDOR_LINKS = ["Syphon.framework", "Spout2"];

const NATIVE_DIR = "packages/native";

type Side = "head" | "base";

type TargetRun = {
  readonly target: string;
  readonly status: RunStatus;
  readonly measurements: readonly NativeMeasurement[];
};

type RoundRun = { readonly head: readonly TargetRun[]; readonly base: readonly TargetRun[] };

type NativeBenchInput = {
  readonly root: string;
  readonly baseRoot: string;
  readonly accepted: ReadonlySet<string>;
  /** Scratch space for criterion's output; removed afterwards. */
  readonly workDir: string;
  readonly logFd: number;
};

export type NativeBenchResult = {
  readonly cases: readonly ReportLine[];
  readonly cargo: RunStatus;
};

const lexists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** Links the head's vendored SDKs into the base checkout, which has only the tracked sources. */
export const linkBaseVendor = (root: string, baseRoot: string): void => {
  for (const name of VENDOR_LINKS) {
    const source = join(root, "vendor", name);
    const target = join(baseRoot, "vendor", name);
    if (!existsSync(source) || lexists(target)) continue;
    mkdirSync(dirname(target), { recursive: true });
    // "junction" lets Windows link a directory without admin rights; other platforms ignore it.
    symlinkSync(realpathSync(source), target, "junction");
  }
};

const buildBenches = (checkout: string, logFd: number): readonly BenchExecutable[] | undefined => {
  const result = spawnSync(
    "cargo",
    ["bench", "--no-run", "--message-format=json-render-diagnostics"],
    {
      cwd: join(checkout, NATIVE_DIR),
      env: childEnv(),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", logFd],
    },
  );
  if (result.status !== 0) return undefined;
  return parseBenchExecutables(result.stdout);
};

/** What one run left in its CRITERION_HOME. */
export type CriterionDir = {
  readonly measurements: readonly NativeMeasurement[];
  /** Benchmarks whose output was there but could not be read. */
  readonly problems: readonly string[];
};

const readIfExists = (path: string): string | undefined =>
  existsSync(path) ? readFileSync(path, "utf8") : undefined;

const readBenchmark = (dir: string, newDir: string, target: string): CriterionDir => {
  const sample = readIfExists(join(dir, newDir, "sample.json"));
  if (sample === undefined)
    return { measurements: [], problems: [`${newDir}: sample.json is missing`] };
  const parsed = parseCriterionSample(
    readFileSync(join(dir, newDir, "benchmark.json"), "utf8"),
    sample,
  );
  if (parsed === undefined)
    return {
      measurements: [],
      problems: [`${newDir}: benchmark.json or sample.json is not criterion's format`],
    };
  return { measurements: [{ target, ...parsed }], problems: [] };
};

/** Reads every `<benchmark>/new/` criterion wrote under `dir`. */
export const readCriterionDir = (dir: string, target: string): CriterionDir => {
  if (!existsSync(dir)) return { measurements: [], problems: [] };
  const benchmarks = readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(`${sep}new${sep}benchmark.json`))
    .map((path) => readBenchmark(dir, dirname(path), target));
  return {
    measurements: benchmarks.flatMap((benchmark) => benchmark.measurements),
    problems: benchmarks.flatMap((benchmark) => benchmark.problems),
  };
};

/**
 * The environment of one bench process. The hook starts the executables itself, so cargo's
 * `[env]` (root .cargo/config.toml) does not reach them: dyld is pointed at the checkout's
 * vendored Syphon.framework here instead, the same way cargo does for `cargo test` / `cargo bench`.
 */
export const benchProcessEnv = (
  parent: NodeJS.ProcessEnv,
  criterionHome: string,
  checkout: string,
): NodeJS.ProcessEnv => ({
  ...parent,
  CRITERION_HOME: criterionHome,
  DYLD_FALLBACK_FRAMEWORK_PATH: join(checkout, "vendor"),
});

/** Where one bench process writes (`home`) and which checkout's vendored SDKs it loads. */
export type TargetRunPlace = { readonly home: string; readonly checkout: string };

/** Runs one bench executable with its own CRITERION_HOME; `args` defaults to the hook's timings. */
export const runTarget = (
  exe: BenchExecutable,
  { home, checkout }: TargetRunPlace,
  logFd: number,
  args: readonly string[] = CRITERION_ARGS,
): TargetRun => {
  const exitCode = spawnSync(exe.executable, args, {
    env: benchProcessEnv(childEnv(), home, checkout),
    stdio: ["ignore", logFd, logFd],
  }).status;
  const { measurements, problems } = readCriterionDir(home, exe.target);
  return {
    target: exe.target,
    measurements,
    status: targetRunStatus({
      target: exe.target,
      exitCode,
      measurements,
      problems,
      platform: process.platform,
    }),
  };
};

const checkoutOf = (side: Side, input: NativeBenchInput): string => {
  switch (side) {
    case "head":
      return input.root;
    case "base":
      return input.baseRoot;
    default: {
      const _exhaustive: never = side;
      throw new Error(`unhandled side: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

const runOne = (
  side: Side,
  exe: BenchExecutable,
  round: number,
  input: NativeBenchInput,
): TargetRun =>
  runTarget(
    exe,
    {
      home: join(input.workDir, `${round}-${side}-${exe.target}`),
      checkout: checkoutOf(side, input),
    },
    input.logFd,
  );

// Head and base of a target run back to back, so a drift of the machine lands on both. The first of a
// pair runs slightly slower, so rounds alternate which side goes first.
const runPair = (
  round: number,
  head: BenchExecutable,
  base: BenchExecutable | undefined,
  input: NativeBenchInput,
): RoundRun => {
  if (base === undefined) return { head: [runOne("head", head, round, input)], base: [] };
  if (round % 2 === 0) {
    const headRun = runOne("head", head, round, input);
    return { head: [headRun], base: [runOne("base", base, round, input)] };
  }
  const baseRun = runOne("base", base, round, input);
  return { head: [runOne("head", head, round, input)], base: [baseRun] };
};

const runRound = (
  round: number,
  head: readonly BenchExecutable[],
  base: readonly BenchExecutable[],
  input: NativeBenchInput,
): RoundRun => {
  const pairs = head.map((exe) =>
    runPair(
      round,
      exe,
      base.find((candidate) => candidate.target === exe.target),
      input,
    ),
  );
  return { head: pairs.flatMap((pair) => pair.head), base: pairs.flatMap((pair) => pair.base) };
};

const runRounds = (
  head: readonly BenchExecutable[],
  base: readonly BenchExecutable[],
  input: NativeBenchInput,
  pass: string,
): readonly RoundRun[] =>
  Array.from({ length: ROUNDS }, (_, round) =>
    runRound(round, head, base, { ...input, workDir: join(input.workDir, pass) }),
  );

type BaseBuild =
  | { readonly kind: "built"; readonly exes: readonly BenchExecutable[] }
  | { readonly kind: "unavailable"; readonly target: BaseTarget };

const buildBase = (baseRoot: string, logFd: number): BaseBuild => {
  if (!existsSync(join(baseRoot, NATIVE_DIR, "benches")))
    return {
      kind: "unavailable",
      target: { kind: "absent", reason: "the base has no packages/native/benches" },
    };
  const exes = buildBenches(baseRoot, logFd);
  if (exes === undefined)
    return {
      kind: "unavailable",
      target: { kind: "failed", reason: "cargo bench --no-run failed in the base; see the log" },
    };
  return { kind: "built", exes };
};

const failureOf = (run: TargetRun): readonly string[] => {
  switch (run.status.kind) {
    case "ok":
      return [];
    case "failed":
      return [run.status.reason];
    default: {
      const _exhaustive: never = run.status;
      throw new Error(`unhandled run status: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

const firstFailure = (runs: readonly TargetRun[]): string | undefined => runs.flatMap(failureOf)[0];

const baseTargetsOf = (
  heads: readonly BenchExecutable[],
  build: BaseBuild,
  rounds: readonly RoundRun[],
): ReadonlyMap<string, BaseTarget> => {
  switch (build.kind) {
    case "unavailable":
      return new Map(heads.map((exe) => [exe.target, build.target]));
    case "built":
      return new Map(
        build.exes.map((exe): [string, BaseTarget] => {
          const failure = firstFailure(
            rounds.flatMap((round) => round.base.filter((run) => run.target === exe.target)),
          );
          if (failure === undefined) return [exe.target, { kind: "measured" }];
          return [exe.target, { kind: "failed", reason: `${failure} in the base; see the log` }];
        }),
      );
    default: {
      const _exhaustive: never = build;
      throw new Error(`unhandled base build: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

const measurementsOf = (runs: readonly TargetRun[]): readonly NativeMeasurement[] =>
  runs.flatMap((run) => run.measurements);

type Decision =
  | { readonly kind: "decided"; readonly cases: readonly NativeCase[] }
  | { readonly kind: "failed"; readonly reason: string };

const decide = (
  head: readonly BenchExecutable[],
  build: BaseBuild,
  rounds: readonly RoundRun[],
  accepted: ReadonlySet<string>,
): Decision => {
  const headFailure = firstFailure(rounds.flatMap((round) => round.head));
  if (headFailure !== undefined) return { kind: "failed", reason: headFailure };
  const headRounds = rounds.map((round) => measurementsOf(round.head));
  const first = firstRoundStatus(headRounds);
  if (first.kind === "failed") return first;
  return {
    kind: "decided",
    cases: decideNative({
      headRounds,
      baseRounds: rounds.map((round) => measurementsOf(round.base)),
      baseTargets: baseTargetsOf(head, build, rounds),
      accepted,
    }),
  };
};

const measureAndDecide = (
  head: readonly BenchExecutable[],
  build: BaseBuild,
  input: NativeBenchInput,
  pass: string,
): Decision =>
  decide(
    head,
    build,
    runRounds(head, build.kind === "built" ? build.exes : [], input, pass),
    input.accepted,
  );

const onlyTargets = (
  exes: readonly BenchExecutable[],
  targets: readonly string[],
): readonly BenchExecutable[] => exes.filter((exe) => targets.includes(exe.target));

const onlyBaseTargets = (build: BaseBuild, targets: readonly string[]): BaseBuild =>
  build.kind === "built" ? { kind: "built", exes: onlyTargets(build.exes, targets) } : build;

const confirm = (first: readonly NativeCase[], second: Decision): Decision => {
  switch (second.kind) {
    case "decided":
      return { kind: "decided", cases: confirmNative(first, second.cases) };
    case "failed":
      return second;
    default: {
      const _exhaustive: never = second;
      throw new Error(`unhandled decision: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

// One noisy run must not fail a push, so the targets with a regression are measured again.
const compare = (
  head: readonly BenchExecutable[],
  build: BaseBuild,
  input: NativeBenchInput,
): Decision => {
  const first = measureAndDecide(head, build, input, "first");
  if (first.kind === "failed") return first;
  const again = regressedTargets(first.cases);
  if (again.length === 0) return first;
  return confirm(
    first.cases,
    measureAndDecide(onlyTargets(head, again), onlyBaseTargets(build, again), input, "second"),
  );
};

const resultOf = (decision: Decision): NativeBenchResult => {
  switch (decision.kind) {
    case "decided":
      return { cases: nativeReportLines(decision.cases), cargo: { kind: "ok" } };
    case "failed":
      return { cases: [], cargo: decision };
    default: {
      const _exhaustive: never = decision;
      throw new Error(`unhandled decision: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

/** Builds the Rust benches of the head and the base checkout and compares them like abBench. */
export const runNativeBench = (input: NativeBenchInput): NativeBenchResult => {
  const head = headBuildStatus(buildBenches(input.root, input.logFd));
  if (head.kind === "failed") return { cases: [], cargo: head };
  linkBaseVendor(input.root, input.baseRoot);
  try {
    return resultOf(compare(head.exes, buildBase(input.baseRoot, input.logFd), input));
  } finally {
    rmSync(input.workDir, { recursive: true, force: true });
  }
};
