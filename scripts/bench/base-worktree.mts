import { existsSync } from "node:fs";
import { join } from "node:path";

import { git } from "./git.mts";

/** Checks `mergeBase` out at `baseRoot` as a detached worktree of `root`, adding it if it is not there. */
export const syncBaseWorktree = (root: string, baseRoot: string, mergeBase: string): void => {
  if (existsSync(join(baseRoot, ".git"))) {
    git(baseRoot, ["checkout", "--detach", "--force", mergeBase]);
    return;
  }
  // A deleted directory stays registered, and `worktree add` refuses a registered path.
  git(root, ["worktree", "prune"]);
  git(root, ["worktree", "add", "--detach", baseRoot, mergeBase]);
};
