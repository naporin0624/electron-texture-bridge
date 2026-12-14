import type { WebContents } from "electron";
import { Result } from "neverthrow";
import { ReceiverStoppedError } from "../errors";
import type { SharedTextureReceiverBridge } from "../shared-texture-receiver";
import { toError } from "../to-error";
import type { FrameForward, FrameForwardOptions } from "../types";
import type { SenderConnection } from "./sender-connection";
import { createReducer, transitionsOf } from "./transition";
import type { Step } from "./transition";

/**
 * A shared receiver's lifecycle: `idle` (created, not started, no
 * connection yet) → `receiving` (started when its first connection is
 * admitted) ⇄ `stopped` (its circuit breaker stopped it; the connections
 * stay, and the next admitted connection starts it again) → `released`
 * (its last connection detached, its first forward failed, or the plugin
 * was disposed). A released receiver is disposed and holds nothing.
 * Modelled in specs/frame_source_sender.qnt.
 */
export type ReceiverPhase =
  | { readonly phase: "idle"; readonly receiver: SharedTextureReceiverBridge }
  | {
      readonly phase: "receiving";
      readonly receiver: SharedTextureReceiverBridge;
      readonly connections: ReadonlySet<SenderConnection>;
    }
  | {
      readonly phase: "stopped";
      readonly receiver: SharedTextureReceiverBridge;
      readonly connections: ReadonlySet<SenderConnection>;
    }
  | { readonly phase: "released" };

/** The phases that hold connections. */
type ConnectedPhase = Extract<ReceiverPhase, { readonly phase: "receiving" | "stopped" }>;

export type ReceiverEvent =
  | {
      readonly kind: "attach";
      readonly connection: SenderConnection;
      readonly target: WebContents;
      readonly options: FrameForwardOptions;
    }
  /** The connection's forward exists (follow-up of the `forward` effect); it may join now */
  | {
      readonly kind: "admit";
      readonly connection: SenderConnection;
      readonly forward: FrameForward;
    }
  /** `forwardFrames` threw (follow-up of the `forward` effect); `connect()` rethrows next */
  | { readonly kind: "forward-failed" }
  | { readonly kind: "detach"; readonly connection: SenderConnection }
  | { readonly kind: "release" }
  | { readonly kind: "fps"; readonly fps: number }
  | { readonly kind: "error"; readonly error: Error }
  /** The circuit breaker stopped the receiver (it emitted a `ReceiverStoppedError`) */
  | { readonly kind: "stopped"; readonly error: ReceiverStoppedError };

export type ReceiverEffect =
  /**
   * `receiver.forwardFrames(...)`, then `admit` with the forward. When it
   * throws, nothing was admitted: `forward-failed` follows, then the error
   * is rethrown
   */
  | {
      readonly kind: "forward";
      readonly receiver: SharedTextureReceiverBridge;
      readonly connection: SenderConnection;
      readonly target: WebContents;
      readonly options: FrameForwardOptions;
    }
  /** Give the connection its forward (`forwarded`) */
  | {
      readonly kind: "hand-forward";
      readonly connection: SenderConnection;
      readonly forward: FrameForward;
    }
  | { readonly kind: "start"; readonly receiver: SharedTextureReceiverBridge }
  | { readonly kind: "sever-connection"; readonly connection: SenderConnection }
  | { readonly kind: "dispose-receiver"; readonly receiver: SharedTextureReceiverBridge }
  /** Drop this receiver from the plugin's registry (by identity) */
  | { readonly kind: "forget" }
  | { readonly kind: "deliver-fps"; readonly connection: SenderConnection; readonly fps: number }
  | {
      readonly kind: "deliver-error";
      readonly connection: SenderConnection;
      readonly error: Error;
    };

const defineTransition = transitionsOf<ReceiverPhase, ReceiverEvent, ReceiverEffect>();

const RELEASED: ReceiverPhase = { phase: "released" };

const toForward = (
  receiver: SharedTextureReceiverBridge,
  event: Extract<ReceiverEvent, { readonly kind: "attach" }>,
): ReceiverEffect => ({
  kind: "forward",
  receiver,
  connection: event.connection,
  target: event.target,
  options: event.options,
});

const unchanged = (state: ReceiverPhase): Step<ReceiverPhase, ReceiverEffect> => ({
  next: state,
  effects: [],
});

/** Ask for the forward first; the connection joins only once it exists (`admit`). */
const forwardWhenIdle = defineTransition({
  from: "idle",
  on: "attach",
  to: (state, event) => ({ next: state, effects: [toForward(state.receiver, event)] }),
});

const forwardWhileReceiving = defineTransition({
  from: "receiving",
  on: "attach",
  to: (state, event) => ({ next: state, effects: [toForward(state.receiver, event)] }),
});

const forwardWhileStopped = defineTransition({
  from: "stopped",
  on: "attach",
  to: (state, event) => ({ next: state, effects: [toForward(state.receiver, event)] }),
});

const toHandForward = (
  event: Extract<ReceiverEvent, { readonly kind: "admit" }>,
): ReceiverEffect => ({
  kind: "hand-forward",
  connection: event.connection,
  forward: event.forward,
});

/** Start after the first forward is attached, so an early error has a connection to land on. */
const startOnFirstAttach = defineTransition({
  from: "idle",
  on: "admit",
  to: (state, event) => ({
    next: {
      phase: "receiving",
      receiver: state.receiver,
      connections: new Set([event.connection]),
    },
    effects: [toHandForward(event), { kind: "start", receiver: state.receiver }],
  }),
});

const joinWhileReceiving = defineTransition({
  from: "receiving",
  on: "admit",
  to: (state, event) => ({
    next: { ...state, connections: new Set([...state.connections, event.connection]) },
    effects: [toHandForward(event)],
  }),
});

/**
 * A receiver its circuit breaker stopped starts again once the reconnecting
 * forward exists.
 *
 * This edge can run re-entrantly, from an `onError` listener that reconnects
 * while the stop is being broadcast (#176). Then `start()` runs before the
 * breaker's `emit("error", new ReceiverStoppedError(...))` returns, and it
 * resets the error counter and re-arms push / poll. That is safe only because
 * the breaker in shared-texture-receiver.ts touches no receiver state after
 * that emit. `stopWhileReceiving` must assign `stopped` before its effects
 * run (`dispatch` does); otherwise the reconnect joins as if still receiving
 * and is never started (spec: `bugEffectsBeforeAssign`).
 */
const restartOnAttach = defineTransition({
  from: "stopped",
  on: "admit",
  to: (state, event) => ({
    next: {
      phase: "receiving",
      receiver: state.receiver,
      connections: new Set([...state.connections, event.connection]),
    },
    effects: [toHandForward(event), { kind: "start", receiver: state.receiver }],
  }),
});

/** Released while its forward was being made: hand it over, then sever (which disposes it). */
const refuseAfterRelease = defineTransition({
  from: "released",
  on: "admit",
  to: (state, event) => ({
    next: state,
    effects: [toHandForward(event), { kind: "sever-connection", connection: event.connection }],
  }),
});

/** A released receiver hands back a detached, inactive handle. */
const refuseWhenReleased = defineTransition({
  from: "released",
  on: "attach",
  to: (state, event) => ({
    next: state,
    effects: [{ kind: "sever-connection", connection: event.connection }],
  }),
});

const ignoreDetachWhenIdle = defineTransition({ from: "idle", on: "detach", to: unchanged });

const remainingAfter = (
  connections: ReadonlySet<SenderConnection>,
  leaving: SenderConnection,
): ReadonlySet<SenderConnection> =>
  new Set([...connections].filter((connection) => connection !== leaving));

/** Remove a connection; the last one out releases the receiver. */
const leave = (
  state: ConnectedPhase,
  leaving: SenderConnection,
): Step<ReceiverPhase, ReceiverEffect> => {
  const connections = remainingAfter(state.connections, leaving);
  if (connections.size > 0) return { next: { ...state, connections }, effects: [] };
  return {
    next: RELEASED,
    effects: [{ kind: "dispose-receiver", receiver: state.receiver }, { kind: "forget" }],
  };
};

const leaveWhileReceiving = defineTransition({
  from: "receiving",
  on: "detach",
  to: (state, event) => leave(state, event.connection),
});

const leaveWhileStopped = defineTransition({
  from: "stopped",
  on: "detach",
  to: (state, event) => leave(state, event.connection),
});

/** Re-entrant: a connection disposed while its receiver was being released. */
const ignoreDetachWhenReleased = defineTransition({
  from: "released",
  on: "detach",
  to: unchanged,
});

const releaseIdle = defineTransition({
  from: "idle",
  on: "release",
  to: (state) => ({
    next: RELEASED,
    effects: [{ kind: "dispose-receiver", receiver: state.receiver }, { kind: "forget" }],
  }),
});

/** The first forward threw: no connection holds the idle receiver, so drop it. */
const releaseIdleOnFailedForward = defineTransition({
  from: "idle",
  on: "forward-failed",
  to: (state) => ({
    next: RELEASED,
    effects: [{ kind: "dispose-receiver", receiver: state.receiver }, { kind: "forget" }],
  }),
});

/** A joining forward threw: the connections already admitted keep the receiver. */
const ignoreFailedForwardWhileReceiving = defineTransition({
  from: "receiving",
  on: "forward-failed",
  to: unchanged,
});

const ignoreFailedForwardWhileStopped = defineTransition({
  from: "stopped",
  on: "forward-failed",
  to: unchanged,
});

const ignoreFailedForwardWhenReleased = defineTransition({
  from: "released",
  on: "forward-failed",
  to: unchanged,
});

/** Sever every connection, then dispose the receiver and drop it from the registry. */
const release = (state: ConnectedPhase): Step<ReceiverPhase, ReceiverEffect> => ({
  next: RELEASED,
  effects: [
    ...Array.from(
      state.connections,
      (connection): ReceiverEffect => ({ kind: "sever-connection", connection }),
    ),
    { kind: "dispose-receiver", receiver: state.receiver },
    { kind: "forget" },
  ],
});

const releaseReceiving = defineTransition({ from: "receiving", on: "release", to: release });
const releaseStopped = defineTransition({ from: "stopped", on: "release", to: release });

const ignoreReleaseWhenReleased = defineTransition({
  from: "released",
  on: "release",
  to: unchanged,
});

/**
 * One delivery per connection attached right now (a snapshot): a callback
 * may dispose a later connection, whose delivery then hits `detached`.
 */
const fpsDeliveries = (
  connections: ReadonlySet<SenderConnection>,
  fps: number,
): readonly ReceiverEffect[] =>
  Array.from(
    connections,
    (connection): ReceiverEffect => ({ kind: "deliver-fps", connection, fps }),
  );

const errorDeliveries = (
  connections: ReadonlySet<SenderConnection>,
  error: Error,
): readonly ReceiverEffect[] =>
  Array.from(
    connections,
    (connection): ReceiverEffect => ({ kind: "deliver-error", connection, error }),
  );

const broadcastFps = defineTransition({
  from: "receiving",
  on: "fps",
  to: (state, event) => ({ next: state, effects: fpsDeliveries(state.connections, event.fps) }),
});

const broadcastError = defineTransition({
  from: "receiving",
  on: "error",
  to: (state, event) => ({ next: state, effects: errorDeliveries(state.connections, event.error) }),
});

/** A send still in flight when the receiver stopped may settle afterwards. */
const broadcastFpsWhileStopped = defineTransition({
  from: "stopped",
  on: "fps",
  to: (state, event) => ({ next: state, effects: fpsDeliveries(state.connections, event.fps) }),
});

const broadcastErrorWhileStopped = defineTransition({
  from: "stopped",
  on: "error",
  to: (state, event) => ({ next: state, effects: errorDeliveries(state.connections, event.error) }),
});

/**
 * The circuit breaker stopped the receiver: every connection hears the
 * `ReceiverStoppedError`, and the phase remembers it so the next admitted
 * connection starts the receiver again.
 */
const stopWhileReceiving = defineTransition({
  from: "receiving",
  on: "stopped",
  to: (state, event) => ({
    next: { phase: "stopped", receiver: state.receiver, connections: state.connections },
    effects: errorDeliveries(state.connections, event.error),
  }),
});

/** The breaker can trip again (a late error) before any restart; report it again. */
const repeatStopWhenStopped = defineTransition({
  from: "stopped",
  on: "stopped",
  to: (state, event) => ({ next: state, effects: errorDeliveries(state.connections, event.error) }),
});

/** An idle receiver was never started, so it cannot stop; a released one no longer reports. */
const ignoreStopWhenIdle = defineTransition({ from: "idle", on: "stopped", to: unchanged });
const ignoreStopWhenReleased = defineTransition({ from: "released", on: "stopped", to: unchanged });

const ignoreFpsWhenIdle = defineTransition({ from: "idle", on: "fps", to: unchanged });
const ignoreErrorWhenIdle = defineTransition({ from: "idle", on: "error", to: unchanged });
/** The receiver may still emit after it was disposed. */
const ignoreFpsWhenReleased = defineTransition({ from: "released", on: "fps", to: unchanged });
const ignoreErrorWhenReleased = defineTransition({ from: "released", on: "error", to: unchanged });

/** The shared receiver's state diagram. Every pair not listed here throws. */
const RECEIVER_TRANSITIONS = [
  forwardWhenIdle,
  forwardWhileReceiving,
  forwardWhileStopped,
  refuseWhenReleased,
  startOnFirstAttach,
  joinWhileReceiving,
  restartOnAttach,
  refuseAfterRelease,
  releaseIdleOnFailedForward,
  ignoreFailedForwardWhileReceiving,
  ignoreFailedForwardWhileStopped,
  ignoreFailedForwardWhenReleased,
  ignoreDetachWhenIdle,
  leaveWhileReceiving,
  leaveWhileStopped,
  ignoreDetachWhenReleased,
  releaseIdle,
  releaseReceiving,
  releaseStopped,
  ignoreReleaseWhenReleased,
  broadcastFps,
  broadcastError,
  broadcastFpsWhileStopped,
  broadcastErrorWhileStopped,
  stopWhileReceiving,
  repeatStopWhenStopped,
  ignoreStopWhenIdle,
  ignoreStopWhenReleased,
  ignoreFpsWhenIdle,
  ignoreErrorWhenIdle,
  ignoreFpsWhenReleased,
  ignoreErrorWhenReleased,
] as const;

export const reduceReceiver = createReducer("shared receiver", RECEIVER_TRANSITIONS);

/**
 * The receiver's `"error"` as an event. The circuit breaker has already
 * called `stop()` when it emits its `ReceiverStoppedError`, so that one
 * error is the receiver's only signal that it stopped.
 */
const toErrorEvent = (error: Error): ReceiverEvent =>
  error instanceof ReceiverStoppedError ? { kind: "stopped", error } : { kind: "error", error };

type ForwardEffect = Extract<ReceiverEffect, { readonly kind: "forward" }>;

/** `forwardFrames` with its throw folded into a Result, so the driver can clean up first. */
const forwardFramesFor = Result.fromThrowable(
  (effect: ForwardEffect): FrameForward =>
    effect.receiver.forwardFrames(effect.target, effect.options),
  toError,
);

/**
 * One receiver per (senderName, flipY choice), shared by every connection
 * to that source, so a frame is received and imported once however many
 * targets show it. `onReleased` lets the plugin drop this entry from its
 * registry — by identity, so a released entry never removes a newer one.
 */
export class SharedReceiver {
  readonly key: string;
  private readonly onReleased: (shared: SharedReceiver) => void;
  private state: ReceiverPhase;

  constructor(
    key: string,
    receiver: SharedTextureReceiverBridge,
    onReleased: (shared: SharedReceiver) => void,
  ) {
    this.key = key;
    this.onReleased = onReleased;
    this.state = { phase: "idle", receiver };
    receiver.on("fps", (fps) => this.dispatch({ kind: "fps", fps }));
    receiver.on("error", (error) => this.dispatch(toErrorEvent(error)));
  }

  /** The only place that assigns the state; effects run in order after it. */
  dispatch(event: ReceiverEvent): void {
    const { next, effects } = reduceReceiver(this.state, event);
    this.state = next;
    for (const effect of effects) {
      this.run(effect);
    }
  }

  /** Admit the connection with its new forward; if `forwardFrames` threw, clean up, then rethrow. */
  private forward(effect: ForwardEffect): void {
    forwardFramesFor(effect).match(
      (forward) => this.dispatch({ kind: "admit", connection: effect.connection, forward }),
      (error) => {
        this.dispatch({ kind: "forward-failed" });
        throw error;
      },
    );
  }

  private run(effect: ReceiverEffect): void {
    switch (effect.kind) {
      case "forward":
        this.forward(effect);
        return;
      case "hand-forward":
        effect.connection.dispatch({ kind: "forwarded", forward: effect.forward });
        return;
      case "start":
        effect.receiver.start();
        return;
      case "sever-connection":
        effect.connection.dispatch({ kind: "sever" });
        return;
      case "dispose-receiver":
        effect.receiver.dispose();
        return;
      case "forget":
        this.onReleased(this);
        return;
      case "deliver-fps":
        effect.connection.dispatch({ kind: "fps", fps: effect.fps });
        return;
      case "deliver-error":
        effect.connection.dispatch({ kind: "error", error: effect.error });
        return;
      // mutator-disable: exhaustive never default; ReceiverEffect is built only inside this module by reduceReceiver (not exported from the package entry points), and TS rejects a missing case
      default: {
        const _exhaustive: never = effect;
        throw new Error(`unhandled receiver effect: ${JSON.stringify(_exhaustive)}`);
      }
      // mutator-enable
    }
  }
}
