import { err } from "neverthrow";
import type { Result } from "neverthrow";
import type { Plugin } from "./types";

/** First match wins: the first plugin returning `ok` decides; `err(input)` when none does. */
const run = <T>(input: string, plugins: readonly Plugin<T>[]): Result<T, string> => {
  const [head, ...tail] = plugins;
  if (head === undefined) return err(input);
  const result = head.run(input);
  if (result.isOk()) return result;
  return run(input, tail);
};

export const createRunner =
  <T>(plugins: readonly Plugin<T>[]) =>
  (input: string): Result<T, string> =>
    run<T>(input, plugins);
