import { formatMs, formatPercent } from "@napolab/texture-bridge-bench/ab-outcome";

import type { ReportLine } from "@napolab/texture-bridge-bench/ab-outcome";
import type { CargoStatus } from "./native-run.mts";
import type { PushRef } from "./push-refs.mts";

export type PushSummary = {
  /** Short sha of the merge-base the head was compared against. */
  readonly baseSha: string;
  readonly cases: readonly ReportLine[];
  readonly load: readonly number[];
  readonly logPath: string;
  /** The bench measures the working tree, so uncommitted changes are in the numbers. */
  readonly dirty: boolean;
  readonly vitest: "ok" | "failed";
  /** The Rust benches of packages/native. */
  readonly cargo: CargoStatus;
};

const firstLine = (text: string): string => text.split("\n")[0] ?? "";

const caseLine = (line: ReportLine): string => {
  switch (line.outcome) {
    case "regressed":
      return `  FAIL ${line.name}  ${formatPercent(line.ratio)}  (${formatMs(line.baseP50Ms)} → ${formatMs(line.headP50Ms)})`;
    case "accepted":
      return `  acc  ${line.name}  ${formatPercent(line.ratio)}  (Bench-Accept)`;
    case "pass":
      return `  ok   ${line.name}  ${formatPercent(line.ratio)}`;
    case "no-baseline":
      return `  new  ${line.name}  ${formatMs(line.headP50Ms)} (no baseline: ${firstLine(line.reason)})`;
    case "base-error":
      return `  ERR  ${line.name}  base failed to load: ${firstLine(line.reason)}`;
    case "head-only":
      return `  head ${line.name}  ${formatMs(line.headP50Ms)}`;
    default: {
      const _exhaustive: never = line;
      throw new Error(`unhandled report line: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

const regressionsOf = (summary: PushSummary): readonly ReportLine[] =>
  summary.cases.filter((line) => line.outcome === "regressed");

const baseErrorsOf = (summary: PushSummary): readonly ReportLine[] =>
  summary.cases.filter((line) => line.outcome === "base-error");

/** Cases that stop the push by themselves; vitest also fails on them, so its failure is explained. */
export const hasBlockingCase = (cases: readonly ReportLine[]): boolean =>
  cases.some((line) => line.outcome === "regressed" || line.outcome === "base-error");

const headerLine = (summary: PushSummary): string =>
  summary.cases.length === 0 && summary.cargo.kind !== "failed"
    ? `pre-push bench: no bench touches the change (base ${summary.baseSha})`
    : `pre-push bench: ${summary.cases.length} cases (base ${summary.baseSha})`;

const cargoNote = (cargo: CargoStatus): readonly string[] => {
  switch (cargo.kind) {
    case "failed":
      return [`  cargo bench failed in the head (${cargo.reason}); see the log`];
    case "ok":
    case "skipped":
      return [];
    default: {
      const _exhaustive: never = cargo;
      throw new Error(`unhandled cargo status: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

const notes = (summary: PushSummary): readonly string[] => [
  ...(summary.dirty
    ? ["  note: working tree is dirty: the bench measured it, not the pushed commit"]
    : []),
  ...(summary.vitest === "failed" && !hasBlockingCase(summary.cases)
    ? ["  vitest failed without a bench regression; see the log"]
    : []),
  ...cargoNote(summary.cargo),
];

const acceptHint = (regressions: readonly ReportLine[]): readonly string[] =>
  regressions.length === 0
    ? []
    : [
        "→ push を止めました。意図した遅延なら commit message に trailer を足して push し直す:",
        ...regressions.map((line) => `    Bench-Accept: ${line.name}`),
      ];

const baseErrorHint = (errors: readonly ReportLine[]): readonly string[] =>
  errors.length === 0
    ? []
    : [
        "→ push を止めました。base の module が読めないか、base の native bench が build できず、比べられなかった case がある（SKIP_BENCH=1 で飛ばせる）",
      ];

export const formatSummary = (summary: PushSummary): string =>
  [
    headerLine(summary),
    ...summary.cases.map(caseLine),
    ...notes(summary),
    `load ${summary.load.map((value) => value.toFixed(1)).join(" ")}   log: ${summary.logPath}`,
    ...acceptHint(regressionsOf(summary)),
    ...baseErrorHint(baseErrorsOf(summary)),
  ].join("\n");

export const exitCodeOf = (summary: PushSummary): 0 | 1 =>
  summary.vitest === "failed" || summary.cargo.kind === "failed" || hasBlockingCase(summary.cases)
    ? 1
    : 0;

export const formatSkippedRef = (ref: PushRef): string =>
  `pre-push bench: skipped ${ref.localRef} (${ref.localSha.slice(0, 9)} is not the checked-out HEAD, and the bench measures the working tree)`;
