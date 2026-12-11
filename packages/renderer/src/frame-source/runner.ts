import { err } from "neverthrow";
import type { Result } from "neverthrow";

/**
 * Internal processor plugin: `err(input)` when it does not handle `input`.
 * `I` is the input (a ref string for the router, a `(state, event)` pair for
 * a transition table). Never part of the public API.
 */
export interface Plugin<T, I = string> {
  run(input: I): Result<T, I>;
}

/** First match wins: the first plugin returning `ok` decides; `err(input)` when none does. */
const run = <T, I>(input: I, plugins: readonly Plugin<T, I>[]): Result<T, I> => {
  const [head, ...tail] = plugins;
  if (head === undefined) return err(input);
  const result = head.run(input);
  if (result.isOk()) return result;
  return run(input, tail);
};

export const createRunner =
  <T, I = string>(plugins: readonly Plugin<T, I>[]) =>
  (input: I): Result<T, I> =>
    run<T, I>(input, plugins);
