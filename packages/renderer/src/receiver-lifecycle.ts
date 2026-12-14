/**
 * Lifecycle of the RGBA-readback receiver bridge (`createTextureReceiver`).
 *
 * The bridge holds one `ReceiverPhase`. Every public method and every timer
 * tick becomes a `ReceiverEvent`; `reduceReceiver` decides the next phase and
 * the effects to run, and the bridge's `dispatch` is the only place that
 * assigns the phase and runs them. The timer is generic so the reducer can be
 * table-tested without `setInterval`.
 *
 * `starting` exists only between the `create-timer` effect and the
 * `timer-started` event that carries the new timer back: `setInterval` is an
 * effect, so its result returns as a follow-up event rather than being
 * assigned directly. A timer that arrives when nobody is waiting for it is
 * cleared.
 */

export type ReceiverPhase<T> =
  | { readonly phase: "idle" }
  | { readonly phase: "starting" }
  | { readonly phase: "polling"; readonly timer: T }
  | { readonly phase: "disposed" };

export type ReceiverEvent<T> =
  | { readonly kind: "start" }
  | { readonly kind: "stop" }
  | { readonly kind: "dispose" }
  | { readonly kind: "tick" }
  | { readonly kind: "timer-started"; readonly timer: T };

export type ReceiverEffect<T> =
  | { readonly kind: "reset-fps" }
  | { readonly kind: "create-timer" }
  | { readonly kind: "clear-timer"; readonly timer: T }
  | { readonly kind: "receive" }
  | { readonly kind: "stop-receiver" }
  | { readonly kind: "emit-disposed" }
  | { readonly kind: "remove-listeners" };

export type ReceiverStep<T> = {
  readonly next: ReceiverPhase<T>;
  readonly effects: readonly ReceiverEffect<T>[];
};

const stay = <T>(phase: ReceiverPhase<T>): ReceiverStep<T> => ({ next: phase, effects: [] });

/** Release the native receiver, announce, then drop every listener — the order `dispose()` always had. */
const disposeEffects = <T>(): readonly ReceiverEffect<T>[] => [
  { kind: "stop-receiver" },
  { kind: "emit-disposed" },
  { kind: "remove-listeners" },
];

const clearStray = <T>(phase: ReceiverPhase<T>, timer: T): ReceiverStep<T> => ({
  next: phase,
  effects: [{ kind: "clear-timer", timer }],
});

const reduceIdle = <T>(
  phase: Extract<ReceiverPhase<T>, { phase: "idle" }>,
  event: ReceiverEvent<T>,
): ReceiverStep<T> => {
  switch (event.kind) {
    case "start":
      return {
        next: { phase: "starting" },
        effects: [{ kind: "reset-fps" }, { kind: "create-timer" }],
      };
    case "stop":
    case "tick":
      return stay(phase);
    case "dispose":
      return { next: { phase: "disposed" }, effects: disposeEffects() };
    case "timer-started":
      return clearStray(phase, event.timer);
    // mutator-disable: exhaustive never default; ReceiverPhase / ReceiverEvent are built only inside receiver.ts and receiver-lifecycle.ts, never from public input, and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled receiver event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const reduceStarting = <T>(
  phase: Extract<ReceiverPhase<T>, { phase: "starting" }>,
  event: ReceiverEvent<T>,
): ReceiverStep<T> => {
  switch (event.kind) {
    case "start":
    case "tick":
      return stay(phase);
    case "stop":
      // The timer is still on its way; it lands in `idle` and is cleared there.
      return { next: { phase: "idle" }, effects: [] };
    case "dispose":
      return { next: { phase: "disposed" }, effects: disposeEffects() };
    case "timer-started":
      return { next: { phase: "polling", timer: event.timer }, effects: [] };
    // mutator-disable: exhaustive never default; ReceiverPhase / ReceiverEvent are built only inside receiver.ts and receiver-lifecycle.ts, never from public input, and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled receiver event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const reducePolling = <T>(
  phase: Extract<ReceiverPhase<T>, { phase: "polling" }>,
  event: ReceiverEvent<T>,
): ReceiverStep<T> => {
  switch (event.kind) {
    case "start":
      return stay(phase);
    case "stop":
      return { next: { phase: "idle" }, effects: [{ kind: "clear-timer", timer: phase.timer }] };
    case "dispose":
      return {
        next: { phase: "disposed" },
        effects: [{ kind: "clear-timer", timer: phase.timer }, ...disposeEffects<T>()],
      };
    case "tick":
      return { next: phase, effects: [{ kind: "receive" }] };
    case "timer-started":
      return clearStray(phase, event.timer);
    // mutator-disable: exhaustive never default; ReceiverPhase / ReceiverEvent are built only inside receiver.ts and receiver-lifecycle.ts, never from public input, and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled receiver event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const reduceDisposed = <T>(
  phase: Extract<ReceiverPhase<T>, { phase: "disposed" }>,
  event: ReceiverEvent<T>,
): ReceiverStep<T> => {
  switch (event.kind) {
    case "start":
    case "stop":
    case "dispose":
    case "tick":
      return stay(phase);
    case "timer-started":
      return clearStray(phase, event.timer);
    // mutator-disable: exhaustive never default; ReceiverPhase / ReceiverEvent are built only inside receiver.ts and receiver-lifecycle.ts, never from public input, and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled receiver event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/** Pure: no I/O, no mutation. */
export const reduceReceiver = <T>(
  phase: ReceiverPhase<T>,
  event: ReceiverEvent<T>,
): ReceiverStep<T> => {
  switch (phase.phase) {
    case "idle":
      return reduceIdle(phase, event);
    case "starting":
      return reduceStarting(phase, event);
    case "polling":
      return reducePolling(phase, event);
    case "disposed":
      return reduceDisposed(phase, event);
    // mutator-disable: exhaustive never default; ReceiverPhase / ReceiverEvent are built only inside receiver.ts and receiver-lifecycle.ts, never from public input, and TS rejects a missing case
    default: {
      const _exhaustive: never = phase;
      throw new Error(`unhandled receiver phase: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};
