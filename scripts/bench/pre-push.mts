import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join, relative } from "node:path";

import { parseAcceptList, parseReportLine } from "@napolab/texture-bridge-bench/ab-outcome";
import { syncBaseWorktree } from "./base-worktree.mts";
import { touchedBy } from "./changed-paths.mts";
import { childEnv, git } from "./git.mts";
import { runNativeBench } from "./native-bench.mts";
import { partitionByHead, parsePushRefs, selectBenchRefs } from "./push-refs.mts";
import { exitCodeOf, formatSkippedRef, formatSummary, hasBlockingCase } from "./summary.mts";

import type { ReportLine } from "@napolab/texture-bridge-bench/ab-outcome";
import type { Touched } from "./changed-paths.mts";
import type { NativeBenchResult } from "./native-bench.mts";
import type { PushSummary } from "./summary.mts";

type BenchEnv = {
  readonly BENCH_BASE_ROOT: string;
  readonly BENCH_ACCEPT: string;
  readonly BENCH_REPORT: string;
};

const run = (
  command: string,
  args: readonly string[],
  cwd: string,
  logFd: number,
  extraEnv: Partial<BenchEnv> = {},
): number =>
  spawnSync(command, args, {
    cwd,
    env: { ...childEnv(), ...extraEnv },
    stdio: ["ignore", logFd, logFd],
  }).status ?? 1;

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : JSON.stringify(error);

const hashFile = (path: string): string =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

const REPORTER = "./scripts/bench/report-reporter.mts";

const LOCK_STAMP = "node_modules/.bench-lock-hash";

const lockIsInstalled = (baseRoot: string): boolean =>
  existsSync(join(baseRoot, LOCK_STAMP)) &&
  readFileSync(join(baseRoot, LOCK_STAMP), "utf8") === hashFile(join(baseRoot, "pnpm-lock.yaml"));

const installBase = (baseRoot: string, logFd: number): void => {
  if (lockIsInstalled(baseRoot)) return;
  if (
    run(
      "pnpm",
      ["install", "--frozen-lockfile", "--prefer-offline", "--ignore-scripts"],
      baseRoot,
      logFd,
    ) !== 0
  )
    throw new Error("pnpm install in the base worktree failed");
  writeFileSync(join(baseRoot, LOCK_STAMP), hashFile(join(baseRoot, "pnpm-lock.yaml")));
};

const acceptedNames = (root: string, mergeBase: string, sha: string): string =>
  git(root, [
    "log",
    `${mergeBase}..${sha}`,
    "--format=%(trailers:key=Bench-Accept,valueonly,separator=%x2C)",
  ])
    .split("\n")
    .filter((line) => line.trim() !== "")
    .join(",");

const readReport = (path: string): readonly ReportLine[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .flatMap((line) => parseReportLine(line) ?? [])
    : [];

type Bench = {
  readonly root: string;
  readonly sha: string;
  readonly mergeBase: string;
  readonly touched: Touched;
};

type ReportFiles = {
  readonly reportPath: string;
  readonly logPath: string;
  readonly workDir: string;
};

const reportFiles = (root: string): ReportFiles => {
  const reportDir = join(root, "node_modules/.cache/bench-report");
  mkdirSync(reportDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return {
    reportPath: join(reportDir, `${stamp}.jsonl`),
    logPath: join(reportDir, `${stamp}.log`),
    workDir: join(reportDir, `${stamp}-criterion`),
  };
};

type JsResult = { readonly cases: readonly ReportLine[]; readonly vitest: "ok" | "failed" };

const runJsBench = (root: string, mergeBase: string, env: BenchEnv, logFd: number): JsResult => {
  const status = run(
    "pnpm",
    [
      "vitest",
      "bench",
      "--project",
      "unit (bench)",
      "--changed",
      mergeBase,
      "--passWithNoTests",
      "--reporter",
      "default",
      "--reporter",
      REPORTER,
    ],
    root,
    logFd,
    env,
  );
  const cases = readReport(env.BENCH_REPORT);
  return { cases, vitest: status === 0 || hasBlockingCase(cases) ? "ok" : "failed" };
};

type NativeSkipped = {
  readonly cases: readonly ReportLine[];
  readonly cargo: { readonly kind: "skipped" };
};

const NATIVE_SKIPPED: NativeSkipped = { cases: [], cargo: { kind: "skipped" } };

const runBench = ({ root, sha, mergeBase, touched }: Bench): PushSummary => {
  const files = reportFiles(root);
  // Not under node_modules: vitest externalizes files there instead of transforming them, so the base's .ts modules would not load.
  const baseRoot = join(root, ".bench-base");
  const logFd = openSync(files.logPath, "a");
  try {
    syncBaseWorktree(root, baseRoot, mergeBase);
    const env: BenchEnv = {
      BENCH_BASE_ROOT: baseRoot,
      BENCH_ACCEPT: acceptedNames(root, mergeBase, sha),
      BENCH_REPORT: files.reportPath,
    };
    if (touched.js) installBase(baseRoot, logFd);
    const js: JsResult = touched.js
      ? runJsBench(root, mergeBase, env, logFd)
      : { cases: [], vitest: "ok" };
    const native: NativeBenchResult | NativeSkipped = touched.native
      ? runNativeBench({
          root,
          baseRoot,
          accepted: parseAcceptList(env.BENCH_ACCEPT),
          workDir: files.workDir,
          logFd,
        })
      : NATIVE_SKIPPED;
    return {
      baseSha: mergeBase.slice(0, 9),
      cases: [...js.cases, ...native.cases],
      load: loadavg(),
      logPath: relative(root, files.logPath),
      dirty: git(root, ["status", "--porcelain"]) !== "",
      vitest: js.vitest,
      cargo: native.cargo,
    };
  } finally {
    closeSync(logFd);
  }
};

// BENCH_BASE_REF compares against another branch than main, e.g. to try the hook on a stack of local commits.
const baseRefOf = (): string => process.env.BENCH_BASE_REF ?? "origin/main";

const main = (stdin: string): number => {
  if (process.env.SKIP_BENCH === "1") {
    say("pre-push bench: skipped (SKIP_BENCH=1)");
    return 0;
  }
  const refs = selectBenchRefs(parsePushRefs(stdin));
  if (refs.length === 0) return 0;

  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]);
  const { measured: ref, skipped } = partitionByHead(refs, git(root, ["rev-parse", "HEAD"]));
  for (const other of skipped) say(formatSkippedRef(other));
  if (ref === undefined) return 0;
  const mergeBase = git(root, ["merge-base", ref.localSha, baseRefOf()]);
  const touched = touchedBy(
    git(root, ["diff", "--name-only", mergeBase, ref.localSha])
      .split("\n")
      .filter((file) => file !== ""),
  );
  if (!touched.js && !touched.native) {
    say(
      `pre-push bench: no changes under packages/, scripts/ or the native build since ${mergeBase.slice(0, 9)}, skipped`,
    );
    return 0;
  }
  const summary = runBench({ root, sha: ref.localSha, mergeBase, touched });
  say(formatSummary(summary));
  return exitCodeOf(summary);
};

try {
  process.exitCode = main(readFileSync(0, "utf8"));
} catch (error) {
  say(`pre-push bench: could not run (${describeError(error)}); SKIP_BENCH=1 pushes without it`);
  process.exitCode = 1;
}
