import { err, ok } from "neverthrow";
import { createRunner } from "./runner";
import type { Plugin } from "./runner";

/**
 * Shared kit for the frame source state machines (see
 * .claude/skills/modeling-state-transitions): each edge is a
 * `defineTransition({ from, on, to })`, a machine's edges are a routing
 * array run by the first-match {@link createRunner}, and an unmatched
 * `(phase, event)` pair throws {@link UnmatchedTransitionError}.
 * Internal only — nothing here is exported from the package.
 */

/** A machine's state: a union tagged by `phase`. */
type Phased = { readonly phase: string };
/** A machine's event: a union tagged by `kind`. */
type Kinded = { readonly kind: string };

/** What a transition returns: the next state and the effects the driver runs, in order. */
export type Step<S, E> = { readonly next: S; readonly effects: readonly E[] };

export type TransitionInput<S, V> = { readonly state: S; readonly event: V };

/** One edge: `ok(step)` when it handles the pair, `err(input)` otherwise. */
export type Transition<S, V, E> = Plugin<Step<S, E>, TransitionInput<S, V>>;

type TransitionDefinition<
  S extends Phased,
  V extends Kinded,
  E,
  From extends S["phase"],
  On extends V["kind"],
> = {
  readonly from: From;
  readonly on: On;
  /** Pure: `state` and `event` are already narrowed to `from` / `on`. */
  readonly to: (
    state: Extract<S, { readonly phase: From }>,
    event: Extract<V, { readonly kind: On }>,
  ) => Step<S, E>;
};

const isFrom = <S extends Phased, From extends S["phase"]>(
  state: S,
  from: From,
): state is Extract<S, { readonly phase: From }> => state.phase === from;

const isOn = <V extends Kinded, On extends V["kind"]>(
  event: V,
  on: On,
): event is Extract<V, { readonly kind: On }> => event.kind === on;

const toTransition = <
  S extends Phased,
  V extends Kinded,
  E,
  From extends S["phase"],
  On extends V["kind"],
>(
  definition: TransitionDefinition<S, V, E, From, On>,
): Transition<S, V, E> => ({
  run(input) {
    const { state, event } = input;
    if (!isFrom(state, definition.from) || !isOn(event, definition.on)) return err(input);
    return ok(definition.to(state, event));
  },
});

/** Fix a machine's state / event / effect types once; returns its `defineTransition`. */
export const transitionsOf =
  <S extends Phased, V extends Kinded, E>() =>
  <From extends S["phase"], On extends V["kind"]>(
    definition: TransitionDefinition<S, V, E, From, On>,
  ): Transition<S, V, E> =>
    toTransition(definition);

/** No transition handles this `(phase, event)` pair — always a bug in the machine's table. */
export class UnmatchedTransitionError extends Error {
  override name = "UnmatchedTransitionError";
  constructor(machine: string, phase: string, event: string) {
    super(`${machine}: no transition from "${phase}" on "${event}"`);
  }
}

const throwUnmatched = (machine: string, input: TransitionInput<Phased, Kinded>): never => {
  throw new UnmatchedTransitionError(machine, input.state.phase, input.event.kind);
};

/**
 * The machine's reducer over its routing array: the first matching row's
 * step. The one place a route result is consumed; an unmatched pair throws.
 */
export const createReducer = <S extends Phased, V extends Kinded, E>(
  machine: string,
  transitions: readonly Transition<S, V, E>[],
): ((state: S, event: V) => Step<S, E>) => {
  const route = createRunner(transitions);
  return (state, event) =>
    route({ state, event }).match(
      (step) => step,
      (input) => throwUnmatched(machine, input),
    );
};
