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

import type { ReportLine } from "@napolab/texture-bridge-bench/ab-outcome";
import type { BenchExecutable } from "./criterion.mts";
import type { BaseTarget, NativeCase, NativeMeasurement } from "./native-ab.mts";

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
  readonly ok: boolean;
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
  readonly cargo: "ok" | "failed";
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

const readMedians = (dir: string, target: string): readonly NativeMeasurement[] =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true, encoding: "utf8" })
        .filter((path) => path.endsWith(`new${sep}benchmark.json`))
        .flatMap((path) => {
          const parsed = parseCriterionSample(
            readFileSync(join(dir, path), "utf8"),
            readFileSync(join(dir, dirname(path), "sample.json"), "utf8"),
          );
          return parsed === undefined ? [] : [{ target, ...parsed }];
        })
    : [];

const runTarget = (exe: BenchExecutable, dir: string, logFd: number): TargetRun => {
  const status = spawnSync(exe.executable, CRITERION_ARGS, {
    env: { ...childEnv(), CRITERION_HOME: dir },
    stdio: ["ignore", logFd, logFd],
  }).status;
  return { target: exe.target, ok: status === 0, measurements: readMedians(dir, exe.target) };
};

const runOne = (
  side: Side,
  exe: BenchExecutable,
  round: number,
  { workDir, logFd }: NativeBenchInput,
): TargetRun => runTarget(exe, join(workDir, `${round}-${side}-${exe.target}`), logFd);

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
          const failed = rounds.some((round) =>
            round.base.some((run) => run.target === exe.target && !run.ok),
          );
          if (!failed) return [exe.target, { kind: "measured" }];
          return [
            exe.target,
            { kind: "failed", reason: `${exe.target} failed to run in the base; see the log` },
          ];
        }),
      );
    default: {
      const _exhaustive: never = build;
      throw new Error(`unhandled base build: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

const headFailed = (rounds: readonly RoundRun[]): boolean =>
  rounds.some((round) => round.head.some((run) => !run.ok));

const measurementsOf = (runs: readonly TargetRun[]): readonly NativeMeasurement[] =>
  runs.flatMap((run) => run.measurements);

type Decision = { readonly cases: readonly NativeCase[] } | { readonly cases: undefined };

const measureAndDecide = (
  head: readonly BenchExecutable[],
  build: BaseBuild,
  input: NativeBenchInput,
  pass: string,
): Decision => {
  const base = build.kind === "built" ? build.exes : [];
  const rounds = runRounds(head, base, input, pass);
  if (headFailed(rounds)) return { cases: undefined };
  return {
    cases: decideNative({
      headRounds: rounds.map((round) => measurementsOf(round.head)),
      baseRounds: rounds.map((round) => measurementsOf(round.base)),
      baseTargets: baseTargetsOf(head, build, rounds),
      accepted: input.accepted,
    }),
  };
};

const onlyTargets = (
  exes: readonly BenchExecutable[],
  targets: readonly string[],
): readonly BenchExecutable[] => exes.filter((exe) => targets.includes(exe.target));

const onlyBaseTargets = (build: BaseBuild, targets: readonly string[]): BaseBuild =>
  build.kind === "built" ? { kind: "built", exes: onlyTargets(build.exes, targets) } : build;

// One noisy run must not fail a push, so the targets with a regression are measured again.
const compare = (
  head: readonly BenchExecutable[],
  build: BaseBuild,
  input: NativeBenchInput,
): readonly NativeCase[] | undefined => {
  const first = measureAndDecide(head, build, input, "first").cases;
  if (first === undefined) return undefined;
  const again = regressedTargets(first);
  if (again.length === 0) return first;
  const second = measureAndDecide(
    onlyTargets(head, again),
    onlyBaseTargets(build, again),
    input,
    "second",
  ).cases;
  return second === undefined ? undefined : confirmNative(first, second);
};

/** Builds the Rust benches of the head and the base checkout and compares them like abBench. */
export const runNativeBench = (input: NativeBenchInput): NativeBenchResult => {
  const head = buildBenches(input.root, input.logFd);
  if (head === undefined) return { cases: [], cargo: "failed" };
  linkBaseVendor(input.root, input.baseRoot);
  try {
    const cases = compare(head, buildBase(input.baseRoot, input.logFd), input);
    if (cases === undefined) return { cases: [], cargo: "failed" };
    return { cases: nativeReportLines(cases), cargo: "ok" };
  } finally {
    rmSync(input.workDir, { recursive: true, force: true });
  }
};
