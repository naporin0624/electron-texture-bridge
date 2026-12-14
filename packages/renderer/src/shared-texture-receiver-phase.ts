/**
 * Lifecycle and delivery slots of the shared-texture receiver bridge
 * (`createSharedTextureReceiver`), as unions with pure reducers (see
 * `.claude/skills/modeling-state-transitions` and
 * specs/shared_texture_receiver.qnt, which uses the same phase names).
 *
 * The bridge holds one `ReceiverPhase`. Public methods, native callbacks,
 * timer ticks and send outcomes become `ReceiverEvent`s; `reduceReceiver`
 * decides the next phase and the effects, and the bridge's `_dispatch` is the
 * only place that assigns the phase and runs them. Each target keeps one
 * `SlotPhase`, driven the same way by `reduceSlot`.
 *
 * - `idle`: stopped, below the breaker threshold. `errors` survives `stop()`
 *   (only `start()` and a delivered send reset it); failures are not counted
 *   while stopped.
 * - `polling` / `pushing`: running, with the frame source that phase owns.
 *   `pushing.held` is the newest native frame that arrived while every live
 *   target was busy, kept unimported.
 * - `tripped`: stopped by the breaker (`MAX_CONSECUTIVE_TICK_ERRORS`
 *   consecutive failures).
 *
 * An effect that produces a value comes back as a follow-up event, as in
 * preview-manager-phase.ts: `start` leaves the receiver `idle` with an
 * `open-source` effect, and `timer-started` / `subscribed` move it on. One
 * that arrives when nobody is waiting for it is closed again.
 *
 * Three edges out of Tripped (or Idle) are kept from the code before this
 * union, on purpose:
 *   (i)   `stop` while tripped is a no-op row: the phase stays tripped.
 *   (ii)  a primary send still in flight at the trip that settles
 *         `delivered` goes to idle with the count at 0.
 *   (iii) a late `failed` primary send in idle or tripped is emitted but
 *         not counted: the breaker only trips a running receiver, so a
 *         stopped one never announces `ReceiverStoppedError` (#287).
 */

/**
 * After this many consecutive failures the receiver gives up and stops
 * itself. Prevents flooding the error channel at 60Hz when the native side is
 * permanently broken.
 */
export const MAX_CONSECUTIVE_TICK_ERRORS = 10;

/** The opaque values the reducers pass through; generic so tables need no mocks. */
export type ReceiverValues = {
  readonly timer: unknown;
  readonly frame: unknown;
  readonly slot: unknown;
  readonly forward: unknown;
  readonly shared: unknown;
};

export type ReceiverPhase<V extends ReceiverValues> =
  | { readonly phase: "idle"; readonly errors: number }
  | { readonly phase: "polling"; readonly timer: V["timer"]; readonly errors: number }
  | { readonly phase: "pushing"; readonly held: V["frame"] | null; readonly errors: number }
  | { readonly phase: "tripped" }
  | { readonly phase: "disposed" };

export type ReceiverEvent<V extends ReceiverValues> =
  | { readonly kind: "start" }
  | { readonly kind: "stop" }
  | { readonly kind: "dispose" }
  | { readonly kind: "timer-started"; readonly timer: V["timer"] }
  | { readonly kind: "subscribed" }
  | { readonly kind: "subscribe-failed"; readonly error: Error }
  | { readonly kind: "tick" }
  | { readonly kind: "frame-pushed"; readonly frame: V["frame"] }
  | { readonly kind: "frame-held"; readonly frame: V["frame"] }
  | { readonly kind: "push-rejected"; readonly error: Error }
  | { readonly kind: "failed"; readonly error: Error }
  | { readonly kind: "delivered"; readonly shared: V["shared"] }
  | { readonly kind: "send-settled"; readonly slot: V["slot"] }
  | { readonly kind: "add-target"; readonly forward: V["forward"] }
  | { readonly kind: "set-flip-y"; readonly flip: boolean };

export type ReceiverEffect<V extends ReceiverValues> =
  | { readonly kind: "reset-fps" }
  | { readonly kind: "open-source" }
  | { readonly kind: "create-timer" }
  | { readonly kind: "clear-timer"; readonly timer: V["timer"] }
  | { readonly kind: "unsubscribe" }
  | { readonly kind: "release-handle"; readonly frame: V["frame"] }
  | { readonly kind: "drop-queues" }
  | { readonly kind: "poll" }
  | { readonly kind: "route-frame"; readonly frame: V["frame"] }
  | { readonly kind: "count-fps"; readonly shared: V["shared"] }
  | { readonly kind: "emit-error"; readonly error: Error }
  | { readonly kind: "trip"; readonly error: Error }
  | { readonly kind: "advance-slot"; readonly slot: V["slot"] }
  | { readonly kind: "finish-slot"; readonly slot: V["slot"] }
  | { readonly kind: "add-target"; readonly forward: V["forward"] }
  | { readonly kind: "set-flip-y"; readonly flip: boolean }
  | { readonly kind: "release-targets" }
  | { readonly kind: "stop-receiver" }
  | { readonly kind: "emit-disposed" }
  | { readonly kind: "remove-listeners" };

export type ReceiverStep<V extends ReceiverValues> = {
  readonly next: ReceiverPhase<V>;
  readonly effects: readonly ReceiverEffect<V>[];
};

type Phase<V extends ReceiverValues, K extends ReceiverPhase<V>["phase"]> = Extract<
  ReceiverPhase<V>,
  { phase: K }
>;

type Running<V extends ReceiverValues> = Phase<V, "polling" | "pushing">;

const stay = <V extends ReceiverValues>(phase: ReceiverPhase<V>): ReceiverStep<V> => ({
  next: phase,
  effects: [],
});

const TRIPPED = { phase: "tripped" } as const;

const DISPOSED = { phase: "disposed" } as const;

/** Release every target, the native receiver, announce, drop every listener — `dispose()`'s order. */
const disposeEffects = <V extends ReceiverValues>(): readonly ReceiverEffect<V>[] => [
  { kind: "release-targets" },
  { kind: "stop-receiver" },
  { kind: "emit-disposed" },
  { kind: "remove-listeners" },
];

/** Close the running phase's frame source, its held frame, then every slot's queued frame. */
const teardown = <V extends ReceiverValues>(phase: Running<V>): readonly ReceiverEffect<V>[] => {
  switch (phase.phase) {
    case "polling":
      return [{ kind: "clear-timer", timer: phase.timer }, { kind: "drop-queues" }];
    case "pushing":
      if (phase.held === null) return [{ kind: "unsubscribe" }, { kind: "drop-queues" }];
      return [
        { kind: "unsubscribe" },
        { kind: "release-handle", frame: phase.held },
        { kind: "drop-queues" },
      ];
    // mutator-disable: exhaustive never default; receiver and slot phases and events are built only inside shared-texture-receiver.ts and shared-texture-receiver-phase.ts, never from public input, and TS rejects a missing case
    default: {
      const _exhaustive: never = phase;
      throw new Error(`unhandled running phase: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/**
 * Count one failure. Below the threshold the phase keeps its data with the
 * new count and the failure is emitted; at the threshold the edge goes to
 * `tripped`, closing what `stopping` names first. `trip` is the last effect:
 * a `ReceiverStoppedError` listener may call `start()`, so nothing may run
 * after it (#176).
 */
const countFailure = <V extends ReceiverValues>(
  phase: Running<V>,
  error: Error,
  stopping: readonly ReceiverEffect<V>[],
): ReceiverStep<V> => {
  const errors = phase.errors + 1;
  if (errors < MAX_CONSECUTIVE_TICK_ERRORS) {
    return { next: { ...phase, errors }, effects: [{ kind: "emit-error", error }] };
  }
  return { next: TRIPPED, effects: [...stopping, { kind: "trip", error }] };
};

/** A delivered send resets the count (keeping the phase object when it is already 0) and counts FPS. */
const resetCount = <V extends ReceiverValues>(
  phase: Phase<V, "idle" | "polling" | "pushing">,
  shared: V["shared"],
): ReceiverStep<V> => ({
  next: phase.errors === 0 ? phase : { ...phase, errors: 0 },
  effects: [{ kind: "count-fps", shared }],
});

const opening = <V extends ReceiverValues>(): ReceiverStep<V> => ({
  next: { phase: "idle", errors: 0 },
  effects: [{ kind: "reset-fps" }, { kind: "open-source" }],
});

const reduceIdle = <V extends ReceiverValues>(
  phase: Phase<V, "idle">,
  event: ReceiverEvent<V>,
): ReceiverStep<V> => {
  switch (event.kind) {
    case "start":
      return opening();
    case "timer-started":
      return { next: { phase: "polling", timer: event.timer, errors: phase.errors }, effects: [] };
    case "subscribed":
      return { next: { phase: "pushing", held: null, errors: phase.errors }, effects: [] };
    case "subscribe-failed":
      // The fallback timer starts before the emit: an unhandled "error"
      // throws, and the receiver must not be left started-but-dead.
      return {
        next: phase,
        effects: [{ kind: "create-timer" }, { kind: "emit-error", error: event.error }],
      };
    case "stop":
    case "tick":
    case "push-rejected":
      return stay(phase);
    case "dispose":
      return { next: DISPOSED, effects: disposeEffects() };
    case "frame-pushed":
    case "frame-held":
      return { next: phase, effects: [{ kind: "release-handle", frame: event.frame }] };
    case "failed":
      // (iii), #287: a late primary send failure is reported, not counted.
      return { next: phase, effects: [{ kind: "emit-error", error: event.error }] };
    case "delivered":
      return resetCount(phase, event.shared);
    case "send-settled":
      return { next: phase, effects: [{ kind: "finish-slot", slot: event.slot }] };
    case "add-target":
      return { next: phase, effects: [{ kind: "add-target", forward: event.forward }] };
    case "set-flip-y":
      return { next: phase, effects: [{ kind: "set-flip-y", flip: event.flip }] };
    // mutator-disable: exhaustive never default; receiver and slot phases and events are built only inside shared-texture-receiver.ts and shared-texture-receiver-phase.ts, never from public input, and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled receiver event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const reducePolling = <V extends ReceiverValues>(
  phase: Phase<V, "polling">,
  event: ReceiverEvent<V>,
): ReceiverStep<V> => {
  switch (event.kind) {
    case "start":
    case "subscribe-failed":
      return stay(phase);
    case "stop":
      return { next: { phase: "idle", errors: phase.errors }, effects: teardown(phase) };
    case "dispose":
      return { next: DISPOSED, effects: [...teardown(phase), ...disposeEffects<V>()] };
    case "timer-started":
      return { next: phase, effects: [{ kind: "clear-timer", timer: event.timer }] };
    case "subscribed":
      return { next: phase, effects: [{ kind: "unsubscribe" }] };
    case "tick":
      return { next: phase, effects: [{ kind: "poll" }] };
    case "frame-pushed":
      // A late frame of an earlier subscription: routed while running, as before.
      return { next: phase, effects: [{ kind: "route-frame", frame: event.frame }] };
    case "frame-held":
      // Polling never holds: the tick skips while every target is busy.
      return { next: phase, effects: [{ kind: "release-handle", frame: event.frame }] };
    case "push-rejected":
    case "failed":
      return countFailure(phase, event.error, teardown(phase));
    case "delivered":
      return resetCount(phase, event.shared);
    case "send-settled":
      return { next: phase, effects: [{ kind: "advance-slot", slot: event.slot }] };
    case "add-target":
      return { next: phase, effects: [{ kind: "add-target", forward: event.forward }] };
    case "set-flip-y":
      return { next: phase, effects: [{ kind: "set-flip-y", flip: event.flip }] };
    // mutator-disable: exhaustive never default; receiver and slot phases and events are built only inside shared-texture-receiver.ts and shared-texture-receiver-phase.ts, never from public input, and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled receiver event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/** Route `frame`, releasing the older held frame first: it must never be delivered after `frame` (#115). */
const routeNewest = <V extends ReceiverValues>(
  phase: Phase<V, "pushing">,
  frame: V["frame"],
): ReceiverStep<V> => {
  if (phase.held === null) return { next: phase, effects: [{ kind: "route-frame", frame }] };
  return {
    next: { ...phase, held: null },
    effects: [
      { kind: "release-handle", frame: phase.held },
      { kind: "route-frame", frame },
    ],
  };
};

const reducePushing = <V extends ReceiverValues>(
  phase: Phase<V, "pushing">,
  event: ReceiverEvent<V>,
): ReceiverStep<V> => {
  switch (event.kind) {
    case "start":
    case "subscribe-failed":
      return stay(phase);
    case "stop":
      return { next: { phase: "idle", errors: phase.errors }, effects: teardown(phase) };
    case "dispose":
      return { next: DISPOSED, effects: [...teardown(phase), ...disposeEffects<V>()] };
    case "timer-started":
      return { next: phase, effects: [{ kind: "clear-timer", timer: event.timer }] };
    case "subscribed":
    // The receiver has one subscription: unsubscribing here would drop the live one.
    case "tick":
      return stay(phase);
    case "frame-pushed":
      return routeNewest(phase, event.frame);
    case "frame-held":
      if (phase.held === null) return { next: { ...phase, held: event.frame }, effects: [] };
      return {
        next: { ...phase, held: event.frame },
        effects: [{ kind: "release-handle", frame: phase.held }],
      };
    case "push-rejected":
    case "failed":
      return countFailure(phase, event.error, teardown(phase));
    case "delivered":
      return resetCount(phase, event.shared);
    case "send-settled":
      // The held frame is newer than the slot's queued one: the slot goes
      // idle (dropping its queue) before the held frame is routed, so it can
      // take the frame instead of every target looking busy again.
      if (phase.held === null) {
        return { next: phase, effects: [{ kind: "advance-slot", slot: event.slot }] };
      }
      return {
        next: { ...phase, held: null },
        effects: [
          { kind: "finish-slot", slot: event.slot },
          { kind: "route-frame", frame: phase.held },
        ],
      };
    case "add-target":
      return { next: phase, effects: [{ kind: "add-target", forward: event.forward }] };
    case "set-flip-y":
      return { next: phase, effects: [{ kind: "set-flip-y", flip: event.flip }] };
    // mutator-disable: exhaustive never default; receiver and slot phases and events are built only inside shared-texture-receiver.ts and shared-texture-receiver-phase.ts, never from public input, and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled receiver event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const reduceTripped = <V extends ReceiverValues>(
  phase: Phase<V, "tripped">,
  event: ReceiverEvent<V>,
): ReceiverStep<V> => {
  switch (event.kind) {
    case "start":
      return opening();
    case "stop":
      // (i): stopping a tripped receiver keeps it tripped.
      return stay(phase);
    case "dispose":
      return { next: DISPOSED, effects: disposeEffects() };
    case "timer-started":
      return { next: phase, effects: [{ kind: "clear-timer", timer: event.timer }] };
    case "subscribed":
      return { next: phase, effects: [{ kind: "unsubscribe" }] };
    case "subscribe-failed":
    case "tick":
    case "push-rejected":
      return stay(phase);
    case "frame-pushed":
    case "frame-held":
      return { next: phase, effects: [{ kind: "release-handle", frame: event.frame }] };
    case "failed":
      // (iii), #287: a late primary send failure is reported without tripping again.
      return { next: phase, effects: [{ kind: "emit-error", error: event.error }] };
    case "delivered":
      // (ii): a send in flight at the trip that lands resets the count.
      return {
        next: { phase: "idle", errors: 0 },
        effects: [{ kind: "count-fps", shared: event.shared }],
      };
    case "send-settled":
      return { next: phase, effects: [{ kind: "finish-slot", slot: event.slot }] };
    case "add-target":
      return { next: phase, effects: [{ kind: "add-target", forward: event.forward }] };
    case "set-flip-y":
      return { next: phase, effects: [{ kind: "set-flip-y", flip: event.flip }] };
    // mutator-disable: exhaustive never default; receiver and slot phases and events are built only inside shared-texture-receiver.ts and shared-texture-receiver-phase.ts, never from public input, and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled receiver event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const reduceDisposed = <V extends ReceiverValues>(
  phase: Phase<V, "disposed">,
  event: ReceiverEvent<V>,
): ReceiverStep<V> => {
  switch (event.kind) {
    case "start":
    case "stop":
    case "dispose":
    case "subscribe-failed":
    case "tick":
    case "push-rejected":
    case "failed":
    case "delivered":
    case "add-target":
    case "set-flip-y":
      return stay(phase);
    case "timer-started":
      return { next: phase, effects: [{ kind: "clear-timer", timer: event.timer }] };
    case "subscribed":
      return { next: phase, effects: [{ kind: "unsubscribe" }] };
    case "frame-pushed":
    case "frame-held":
      return { next: phase, effects: [{ kind: "release-handle", frame: event.frame }] };
    case "send-settled":
      return { next: phase, effects: [{ kind: "finish-slot", slot: event.slot }] };
    // mutator-disable: exhaustive never default; receiver and slot phases and events are built only inside shared-texture-receiver.ts and shared-texture-receiver-phase.ts, never from public input, and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled receiver event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/** Pure: no I/O, no mutation. */
export const reduceReceiver = <V extends ReceiverValues>(
  phase: ReceiverPhase<V>,
  event: ReceiverEvent<V>,
): ReceiverStep<V> => {
  switch (phase.phase) {
    case "idle":
      return reduceIdle(phase, event);
    case "polling":
      return reducePolling(phase, event);
    case "pushing":
      return reducePushing(phase, event);
    case "tripped":
      return reduceTripped(phase, event);
    case "disposed":
      return reduceDisposed(phase, event);
    // mutator-disable: exhaustive never default; receiver and slot phases and events are built only inside shared-texture-receiver.ts and shared-texture-receiver-phase.ts, never from public input, and TS rejects a missing case
    default: {
      const _exhaustive: never = phase;
      throw new Error(`unhandled receiver phase: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/**
 * One target's latest-wins delivery slot. While its send is in flight only
 * the newest frame is queued (a reference to that frame's import); a slow
 * target drops its own frames without holding back the others. An idle slot
 * has no queue.
 */
export type SlotPhase<S> =
  | { readonly phase: "idle" }
  | { readonly phase: "sending"; readonly queued: S | null };

/**
 * - `offer`: a new frame for this target (the caller already holds the
 *   reference it passes).
 * - `drop`: release the queued frame (stop, trip, unregister).
 * - `advance`: the send settled on a running receiver; send the queued frame.
 * - `finish`: the send settled and nothing more is sent; release the queue.
 */
export type SlotEvent<S> =
  | { readonly kind: "offer"; readonly shared: S }
  | { readonly kind: "drop" }
  | { readonly kind: "advance" }
  | { readonly kind: "finish" };

export type SlotEffect<S> =
  | { readonly kind: "send"; readonly shared: S }
  | { readonly kind: "release"; readonly shared: S };

export type SlotStep<S> = {
  readonly next: SlotPhase<S>;
  readonly effects: readonly SlotEffect<S>[];
};

export const IDLE_SLOT = { phase: "idle" } as const;

const releasing = <S>(queued: S | null): readonly SlotEffect<S>[] =>
  queued === null ? [] : [{ kind: "release", shared: queued }];

const reduceSending = <S>(
  slot: Extract<SlotPhase<S>, { phase: "sending" }>,
  event: SlotEvent<S>,
): SlotStep<S> => {
  switch (event.kind) {
    case "offer":
      return { next: { phase: "sending", queued: event.shared }, effects: releasing(slot.queued) };
    case "drop":
      if (slot.queued === null) return { next: slot, effects: [] };
      return { next: { phase: "sending", queued: null }, effects: releasing(slot.queued) };
    case "advance":
      if (slot.queued === null) return { next: IDLE_SLOT, effects: [] };
      return {
        next: { phase: "sending", queued: null },
        effects: [{ kind: "send", shared: slot.queued }],
      };
    case "finish":
      return { next: IDLE_SLOT, effects: releasing(slot.queued) };
    // mutator-disable: exhaustive never default; receiver and slot phases and events are built only inside shared-texture-receiver.ts and shared-texture-receiver-phase.ts, never from public input, and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled slot event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const reduceIdleSlot = <S>(
  slot: Extract<SlotPhase<S>, { phase: "idle" }>,
  event: SlotEvent<S>,
): SlotStep<S> => {
  switch (event.kind) {
    case "offer":
      return {
        next: { phase: "sending", queued: null },
        effects: [{ kind: "send", shared: event.shared }],
      };
    case "drop":
    case "advance":
    case "finish":
      // No-op rows: an idle slot has no queued frame to drop, send or release.
      return { next: slot, effects: [] };
    // mutator-disable: exhaustive never default; receiver and slot phases and events are built only inside shared-texture-receiver.ts and shared-texture-receiver-phase.ts, never from public input, and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled slot event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/** Pure: no I/O, no mutation. */
export const reduceSlot = <S>(slot: SlotPhase<S>, event: SlotEvent<S>): SlotStep<S> => {
  switch (slot.phase) {
    case "idle":
      return reduceIdleSlot(slot, event);
    case "sending":
      return reduceSending(slot, event);
    // mutator-disable: exhaustive never default; receiver and slot phases and events are built only inside shared-texture-receiver.ts and shared-texture-receiver-phase.ts, never from public input, and TS rejects a missing case
    default: {
      const _exhaustive: never = slot;
      throw new Error(`unhandled slot phase: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};
