import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import { syncBaseWorktree } from "./base-worktree.mts";
import { git } from "./git.mts";

type Repo = { readonly root: string; readonly baseRoot: string };

const commit = (root: string, content: string): string => {
  writeFileSync(join(root, "a.txt"), content);
  git(root, ["add", "a.txt"]);
  git(root, [
    "-c",
    "user.name=bench",
    "-c",
    "user.email=bench@example.invalid",
    "commit",
    "-q",
    "-m",
    content,
  ]);
  return git(root, ["rev-parse", "HEAD"]);
};

/** A fresh repo in a temp dir, removed when the test finishes. */
const createRepo = (): Repo => {
  const dir = mkdtempSync(join(tmpdir(), "bench-base-"));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const root = join(dir, "repo");
  git(dir, ["init", "-q", root]);
  return { root, baseRoot: join(root, ".bench-base") };
};

describe("syncBaseWorktree", () => {
  it("checks the merge-base out into a new worktree", () => {
    const { root, baseRoot } = createRepo();
    const sha = commit(root, "one");
    syncBaseWorktree(root, baseRoot, sha);
    expect(git(baseRoot, ["rev-parse", "HEAD"])).toBe(sha);
  });

  it("moves an existing worktree to the next merge-base", () => {
    const { root, baseRoot } = createRepo();
    const first = commit(root, "one");
    syncBaseWorktree(root, baseRoot, first);
    const second = commit(root, "two");
    syncBaseWorktree(root, baseRoot, second);
    expect(git(baseRoot, ["rev-parse", "HEAD"])).toBe(second);
  });

  it("adds the worktree again after its directory was deleted while still registered", () => {
    const { root, baseRoot } = createRepo();
    const sha = commit(root, "one");
    syncBaseWorktree(root, baseRoot, sha);
    rmSync(baseRoot, { recursive: true, force: true });
    syncBaseWorktree(root, baseRoot, sha);
    expect(git(baseRoot, ["rev-parse", "HEAD"])).toBe(sha);
  });
});
