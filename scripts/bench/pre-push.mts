import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join, relative } from "node:path";

import { parseReportLine } from "@napolab/texture-bridge-bench/ab-outcome";
import { syncBaseWorktree } from "./base-worktree.mts";
import { childEnv, git } from "./git.mts";
import { partitionByHead, parsePushRefs, selectBenchRefs } from "./push-refs.mts";
import { exitCodeOf, formatSkippedRef, formatSummary, hasBlockingCase } from "./summary.mts";

import type { ReportLine } from "@napolab/texture-bridge-bench/ab-outcome";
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

const prepareBase = (root: string, baseRoot: string, mergeBase: string, logFd: number): void => {
  syncBaseWorktree(root, baseRoot, mergeBase);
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

type Bench = { readonly root: string; readonly sha: string; readonly mergeBase: string };

const runBench = ({ root, sha, mergeBase }: Bench): PushSummary => {
  const reportDir = join(root, "node_modules/.cache/bench-report");
  mkdirSync(reportDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const reportPath = join(reportDir, `${stamp}.jsonl`);
  const logPath = join(reportDir, `${stamp}.log`);
  // Not under node_modules: vitest externalizes files there instead of transforming them, so the base's .ts modules would not load.
  const baseRoot = join(root, ".bench-base");
  const logFd = openSync(logPath, "a");
  try {
    prepareBase(root, baseRoot, mergeBase, logFd);
    const env: BenchEnv = {
      BENCH_BASE_ROOT: baseRoot,
      BENCH_ACCEPT: acceptedNames(root, mergeBase, sha),
      BENCH_REPORT: reportPath,
    };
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
    const cases = readReport(reportPath);
    return {
      baseSha: mergeBase.slice(0, 9),
      cases,
      load: loadavg(),
      logPath: relative(root, logPath),
      dirty: git(root, ["status", "--porcelain"]) !== "",
      vitest: status === 0 || hasBlockingCase(cases) ? "ok" : "failed",
    };
  } finally {
    closeSync(logFd);
  }
};

// Everything a bench can measure lives in the workspace packages; scripts/ holds the hook itself.
const SOURCE_DIRS = ["packages", "scripts"];

const touchesSource = (root: string, mergeBase: string, sha: string): boolean =>
  git(root, ["diff", "--name-only", mergeBase, sha, "--", ...SOURCE_DIRS]) !== "";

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
  const mergeBase = git(root, ["merge-base", ref.localSha, "origin/main"]);
  if (!touchesSource(root, mergeBase, ref.localSha)) {
    say(
      `pre-push bench: no changes under packages/ or scripts/ since ${mergeBase.slice(0, 9)}, skipped`,
    );
    return 0;
  }
  const summary = runBench({ root, sha: ref.localSha, mergeBase });
  say(formatSummary(summary));
  return exitCodeOf(summary);
};

try {
  process.exitCode = main(readFileSync(0, "utf8"));
} catch (error) {
  say(`pre-push bench: could not run (${describeError(error)}); SKIP_BENCH=1 pushes without it`);
  process.exitCode = 1;
}
