import { spawnSync } from "node:child_process";

// git sets these for hooks; left in place they point child git commands at the pushing checkout.
export const childEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"].includes(key),
    ),
  );

export const git = (cwd: string, args: readonly string[]): string => {
  const result = spawnSync("git", args, { cwd, env: childEnv(), encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
};
