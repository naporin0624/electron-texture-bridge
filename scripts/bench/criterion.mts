/** A `[[bench]]` target of packages/native and the executable `cargo bench --no-run` built for it. */
export type BenchExecutable = { readonly target: string; readonly executable: string };

/** One criterion benchmark: its id (the `Bench-Accept` name) and its time per iteration. */
export type CriterionSample = { readonly id: string; readonly ms: number };

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const benchExecutableOf = (message: unknown): readonly BenchExecutable[] => {
  if (!isRecord(message) || message.reason !== "compiler-artifact") return [];
  const { target, executable } = message;
  if (!isRecord(target) || typeof executable !== "string") return [];
  const { kind, name } = target;
  if (!Array.isArray(kind) || !kind.includes("bench") || typeof name !== "string") return [];
  return [{ target: name, executable }];
};

/** Reads the stdout of `cargo bench --no-run --message-format=json…`, one JSON message per line. */
export const parseBenchExecutables = (stdout: string): readonly BenchExecutable[] =>
  stdout.split("\n").flatMap((line) => benchExecutableOf(parseJson(line)));

const NS_PER_MS = 1_000_000;

const isNumberArray = (value: unknown): value is readonly number[] =>
  Array.isArray(value) && value.every((item) => typeof item === "number");

const fastestNsOf = (sample: unknown): number | undefined => {
  if (!isRecord(sample)) return undefined;
  const { iters, times } = sample;
  if (!isNumberArray(iters) || !isNumberArray(times) || iters.length !== times.length)
    return undefined;
  const perIteration = times.map((ns, index) => ns / (iters[index] ?? Number.NaN));
  if (perIteration.length === 0) return undefined;
  return Math.min(...perIteration);
};

/**
 * Reads criterion's `new/benchmark.json` and `new/sample.json` of one benchmark, and takes the
 * fastest sample's time per iteration. Another process on the machine only ever makes a sample
 * slower, so the fastest one moves least between runs: in A/A runs on a loaded mac it stayed within
 * about 13% where criterion's median moved 36% (see .claude/rules/bench.md).
 */
export const parseCriterionSample = (
  benchmarkJson: string,
  sampleJson: string,
): CriterionSample | undefined => {
  const benchmark = parseJson(benchmarkJson);
  const fastestNs = fastestNsOf(parseJson(sampleJson));
  if (!isRecord(benchmark) || typeof benchmark.full_id !== "string" || fastestNs === undefined)
    return undefined;
  return { id: benchmark.full_id, ms: fastestNs / NS_PER_MS };
};
