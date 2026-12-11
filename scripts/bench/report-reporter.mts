import { appendFileSync } from "node:fs";
import { relative } from "node:path";

import { formatReportLine, reportLineOf } from "@napolab/texture-bridge-bench/ab-outcome";

import type { TestCase, Vitest } from "vitest/node";

/** Appends each abBench outcome to `BENCH_REPORT` as JSON Lines; the pre-push hook passes it with `--reporter`. */
export default class BenchReportReporter {
  #root = "";

  onInit(vitest: Vitest): void {
    this.#root = vitest.config.root;
  }

  onTestCaseResult(testCase: TestCase): void {
    const reportPath = process.env.BENCH_REPORT;
    const outcome = testCase.meta().abBench;
    if (reportPath === undefined || reportPath === "" || outcome === undefined) return;
    appendFileSync(
      reportPath,
      formatReportLine(reportLineOf(outcome, relative(this.#root, testCase.module.moduleId))),
    );
  }
}
