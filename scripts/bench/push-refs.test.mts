import { describe, expect, it } from "vitest";

import { parsePushRefs, partitionByHead, selectBenchRefs } from "./push-refs.mts";

const ZERO = "0000000000000000000000000000000000000000";
const SHA = "a".repeat(40);

describe("parsePushRefs", () => {
  it("reads one ref per line and skips blank lines", () => {
    expect(parsePushRefs(`refs/heads/feat ${SHA} refs/heads/feat ${ZERO}\n\n`)).toEqual([
      { localRef: "refs/heads/feat", localSha: SHA, remoteRef: "refs/heads/feat", remoteSha: ZERO },
    ]);
  });

  it("skips a malformed line", () => {
    expect(parsePushRefs("garbage\n")).toEqual([]);
  });
});

describe("selectBenchRefs", () => {
  const ref = (localRef: string, localSha: string, remoteRef: string) => ({
    localRef,
    localSha,
    remoteRef,
    remoteSha: ZERO,
  });

  it("keeps a branch pushed to a branch other than main", () => {
    expect(selectBenchRefs([ref("refs/heads/feat", SHA, "refs/heads/feat")])).toHaveLength(1);
  });

  it("drops deletions, tags and pushes to main", () => {
    expect(
      selectBenchRefs([
        ref("(delete)", ZERO, "refs/heads/feat"),
        ref("refs/tags/v1", SHA, "refs/tags/v1"),
        ref("refs/heads/main", SHA, "refs/heads/main"),
        ref("refs/heads/feat", SHA, "refs/heads/main"),
      ]),
    ).toEqual([]);
  });
});

describe("partitionByHead", () => {
  const HEAD = "c".repeat(40);
  const OTHER = "d".repeat(40);
  const at = (localRef: string, localSha: string) => ({
    localRef,
    localSha,
    remoteRef: localRef,
    remoteSha: ZERO,
  });

  it("measures the ref at HEAD and skips the others", () => {
    expect(
      partitionByHead([at("refs/heads/other", OTHER), at("refs/heads/feat", HEAD)], HEAD),
    ).toEqual({
      measured: at("refs/heads/feat", HEAD),
      skipped: [at("refs/heads/other", OTHER)],
    });
  });

  it("measures once when two refs point at HEAD", () => {
    expect(partitionByHead([at("refs/heads/a", HEAD), at("refs/heads/b", HEAD)], HEAD)).toEqual({
      measured: at("refs/heads/a", HEAD),
      skipped: [],
    });
  });

  it("measures nothing when no ref is at HEAD", () => {
    expect(partitionByHead([at("refs/heads/other", OTHER)], HEAD)).toEqual({
      measured: undefined,
      skipped: [at("refs/heads/other", OTHER)],
    });
  });
});
