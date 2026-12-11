import type { BenchExecutable } from "./criterion.mts";
import type { NativeMeasurement } from "./native-ab.mts";

export type RunStatus =
  | { readonly kind: "ok" }
  | { readonly kind: "failed"; readonly reason: string };

/** How the Rust benches went in the head; "skipped" when the change does not touch them. */
export type CargoStatus = RunStatus | { readonly kind: "skipped" };

// benches/gpu.rs and benches/round_trip.rs have an empty main where there is no Syphon or Spout.
const GPU_PLATFORMS: readonly NodeJS.Platform[] = ["darwin", "win32"];

/** Whether a bench target must leave measurements on this platform. */
export const expectsMeasurements = (target: string, platform: NodeJS.Platform): boolean =>
  target === "cpu" || GPU_PLATFORMS.includes(platform);

type TargetRunInput = {
  readonly target: string;
  /** `null` when a signal ended the process. */
  readonly exitCode: number | null;
  readonly measurements: readonly NativeMeasurement[];
  /** Criterion output that was there but could not be read. */
  readonly problems: readonly string[];
  readonly platform: NodeJS.Platform;
};

/**
 * A run counts only when it exited 0 and left what it should have measured. Exiting 0 is not
 * enough: if criterion stops writing where the hook reads (CRITERION_HOME, sample.json), every case
 * would silently vanish and the push would pass.
 */
export const targetRunStatus = ({
  target,
  exitCode,
  measurements,
  problems,
  platform,
}: TargetRunInput): RunStatus => {
  if (exitCode === null) return { kind: "failed", reason: `${target} exited with a signal` };
  if (exitCode !== 0) return { kind: "failed", reason: `${target} exited with ${exitCode}` };
  const [problem] = problems;
  if (problem !== undefined) return { kind: "failed", reason: `${target}: ${problem}` };
  if (measurements.length === 0 && expectsMeasurements(target, platform))
    return {
      kind: "failed",
      reason: `${target} exited 0 but left no criterion measurement to read`,
    };
  return { kind: "ok" };
};

export type HeadBuild =
  | { readonly kind: "built"; readonly exes: readonly BenchExecutable[] }
  | { readonly kind: "failed"; readonly reason: string };

/** `undefined` when `cargo bench --no-run` failed. No executable means cargo's JSON was not read. */
export const headBuildStatus = (exes: readonly BenchExecutable[] | undefined): HeadBuild => {
  if (exes === undefined) return { kind: "failed", reason: "cargo bench --no-run failed" };
  if (exes.length === 0)
    return { kind: "failed", reason: "cargo bench --no-run reported no bench executable" };
  return { kind: "built", exes };
};

/** The cases come from the head's first round, so an empty one would compare nothing and pass. */
export const firstRoundStatus = (
  headRounds: readonly (readonly NativeMeasurement[])[],
): RunStatus => {
  const [first] = headRounds;
  if (first === undefined || first.length === 0)
    return { kind: "failed", reason: "the head measured nothing" };
  return { kind: "ok" };
};
