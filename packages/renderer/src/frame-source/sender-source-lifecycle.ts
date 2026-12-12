import type { SharedTextureReceiverOptions } from "../shared-texture-receiver";
import type { SharedReceiver } from "./shared-receiver";
import { createReducer, transitionsOf } from "./transition";
import type { Step } from "./transition";

/**
 * The sender plugin's lifecycle: `open` (owns the registry of shared
 * receivers, keyed by sender name + flipY) → `disposed` for good. A
 * disposed plugin refuses `connect()` and has nothing left to release.
 * Modelled in specs/frame_source_sender.qnt (the plugin machine).
 */
export type SenderSourcePhase =
  | { readonly phase: "open"; readonly receivers: ReadonlyMap<string, SharedReceiver> }
  | { readonly phase: "disposed" };

export type SenderSourceEvent =
  /** `connect(id, ...)` needs the receiver for `key` */
  | {
      readonly kind: "connect";
      readonly ref: string;
      readonly key: string;
      readonly options: SharedTextureReceiverOptions;
    }
  /** follow-up of `create-receiver`: the receiver the driver just built */
  | { readonly kind: "register"; readonly ref: string; readonly shared: SharedReceiver }
  /** a receiver released itself (its last connection left) */
  | { readonly kind: "forget"; readonly shared: SharedReceiver }
  | { readonly kind: "dispose" };

export type SenderSourceEffect =
  /** Attach the connection to this receiver */
  | { readonly kind: "use-receiver"; readonly shared: SharedReceiver }
  /** Build an idle receiver for `key`, then dispatch `register` with it */
  | {
      readonly kind: "create-receiver";
      readonly ref: string;
      readonly key: string;
      readonly options: SharedTextureReceiverOptions;
    }
  | { readonly kind: "release-receiver"; readonly shared: SharedReceiver }
  /** Throw `FrameSourceDisposedError` for `ref` */
  | { readonly kind: "refuse-connect"; readonly ref: string };

type SenderSourceStep = Step<SenderSourcePhase, SenderSourceEffect>;

const defineTransition = transitionsOf<SenderSourcePhase, SenderSourceEvent, SenderSourceEffect>();

const without = (
  receivers: ReadonlyMap<string, SharedReceiver>,
  key: string,
): ReadonlyMap<string, SharedReceiver> =>
  new Map(Array.from(receivers).filter(([entryKey]) => entryKey !== key));

/** Reuse the registered receiver for the key, or ask the driver to build one. */
const acquireWhileOpen = defineTransition({
  from: "open",
  on: "connect",
  to: (state, event): SenderSourceStep => {
    const existing = state.receivers.get(event.key);
    if (existing) return { next: state, effects: [{ kind: "use-receiver", shared: existing }] };
    return {
      next: state,
      effects: [
        { kind: "create-receiver", ref: event.ref, key: event.key, options: event.options },
      ],
    };
  },
});

/** A disposed plugin builds nothing: refuse instead of acquiring. */
const refuseConnectWhenDisposed = defineTransition({
  from: "disposed",
  on: "connect",
  to: (state, event): SenderSourceStep => ({
    next: state,
    effects: [{ kind: "refuse-connect", ref: event.ref }],
  }),
});

/**
 * Add the receiver the driver built to the registry, and use it. If the key
 * is already registered — the receiver factory re-entered `connect()` for
 * the same key, and that inner connect registered first (#292) — keep the
 * registered receiver: release the newcomer (it is idle, nothing uses it)
 * and use the registered one, so every live receiver stays reachable from
 * the registry and `dispose()` still releases it.
 */
const registerWhileOpen = defineTransition({
  from: "open",
  on: "register",
  to: (state, event): SenderSourceStep => {
    const registered = state.receivers.get(event.shared.key);
    if (registered) {
      return {
        next: state,
        effects: [
          { kind: "release-receiver", shared: event.shared },
          { kind: "use-receiver", shared: registered },
        ],
      };
    }
    return {
      next: {
        phase: "open",
        receivers: new Map([...state.receivers, [event.shared.key, event.shared]]),
      },
      effects: [{ kind: "use-receiver", shared: event.shared }],
    };
  },
});

/**
 * The plugin was disposed while the receiver was being built (a re-entrant
 * `dispose()` from the receiver factory): release it and refuse the connect.
 */
const releaseLateRegistration = defineTransition({
  from: "disposed",
  on: "register",
  to: (state, event): SenderSourceStep => ({
    next: state,
    effects: [
      { kind: "release-receiver", shared: event.shared },
      { kind: "refuse-connect", ref: event.ref },
    ],
  }),
});

/** Drop the receiver from the registry — only while the registry still points at it. */
const forgetWhileOpen = defineTransition({
  from: "open",
  on: "forget",
  to: (state, event): SenderSourceStep => {
    if (state.receivers.get(event.shared.key) !== event.shared) return { next: state, effects: [] };
    return {
      next: { phase: "open", receivers: without(state.receivers, event.shared.key) },
      effects: [],
    };
  },
});

/** The registry went with the open phase: a late forget has nothing to drop. */
const ignoreForgetWhenDisposed = defineTransition({
  from: "disposed",
  on: "forget",
  to: (state): SenderSourceStep => ({ next: state, effects: [] }),
});

/** Release every registered receiver; the registry is gone with the open phase. */
const disposeOpen = defineTransition({
  from: "open",
  on: "dispose",
  to: (state): SenderSourceStep => ({
    next: { phase: "disposed" },
    effects: Array.from(
      state.receivers.values(),
      (shared): SenderSourceEffect => ({ kind: "release-receiver", shared }),
    ),
  }),
});

/** A second `dispose()` has nothing left to release. */
const ignoreDisposeWhenDisposed = defineTransition({
  from: "disposed",
  on: "dispose",
  to: (state): SenderSourceStep => ({ next: state, effects: [] }),
});

/** The sender plugin's state diagram. Every pair not listed here throws. */
const SENDER_SOURCE_TRANSITIONS = [
  acquireWhileOpen,
  refuseConnectWhenDisposed,
  registerWhileOpen,
  releaseLateRegistration,
  forgetWhileOpen,
  ignoreForgetWhenDisposed,
  disposeOpen,
  ignoreDisposeWhenDisposed,
] as const;

export const reduceSenderSource = createReducer("sender frame source", SENDER_SOURCE_TRANSITIONS);
