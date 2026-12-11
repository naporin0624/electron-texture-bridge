import type { WebContents } from "electron";
import type { SharedTextureReceiverBridge } from "../shared-texture-receiver";
import type { FrameForward, FrameForwardOptions } from "../types";
import type { SenderConnection } from "./sender-connection";
import { createReducer, transitionsOf } from "./transition";
import type { Step } from "./transition";

/**
 * A shared receiver's lifecycle: `idle` (created, not started, no
 * connection yet) → `receiving` (started when its first connection is
 * admitted) → `released`
 * (its last connection detached, or the plugin was disposed). A released
 * receiver is disposed and holds nothing. Modelled in
 * specs/frame_source_sender.qnt.
 */
export type ReceiverPhase =
  | { readonly phase: "idle"; readonly receiver: SharedTextureReceiverBridge }
  | {
      readonly phase: "receiving";
      readonly receiver: SharedTextureReceiverBridge;
      readonly connections: ReadonlySet<SenderConnection>;
    }
  | { readonly phase: "released" };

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
  | { readonly kind: "detach"; readonly connection: SenderConnection }
  | { readonly kind: "release" }
  | { readonly kind: "fps"; readonly fps: number }
  | { readonly kind: "error"; readonly error: Error };

export type ReceiverEffect =
  /**
   * `receiver.forwardFrames(...)`, then `admit` with the forward. When it
   * throws, nothing was admitted: the state is as before the `attach`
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
const leaveWhileReceiving = defineTransition({
  from: "receiving",
  on: "detach",
  to: (state, event) => {
    const connections = remainingAfter(state.connections, event.connection);
    if (connections.size > 0) return { next: { ...state, connections }, effects: [] };
    return {
      next: RELEASED,
      effects: [{ kind: "dispose-receiver", receiver: state.receiver }, { kind: "forget" }],
    };
  },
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

/** Sever every connection, then dispose the receiver and drop it from the registry. */
const releaseReceiving = defineTransition({
  from: "receiving",
  on: "release",
  to: (state) => ({
    next: RELEASED,
    effects: [
      ...Array.from(
        state.connections,
        (connection): ReceiverEffect => ({ kind: "sever-connection", connection }),
      ),
      { kind: "dispose-receiver", receiver: state.receiver },
      { kind: "forget" },
    ],
  }),
});

const ignoreReleaseWhenReleased = defineTransition({
  from: "released",
  on: "release",
  to: unchanged,
});

/**
 * One delivery per connection attached right now (a snapshot): a callback
 * may dispose a later connection, whose delivery then hits `detached`.
 */
const broadcastFps = defineTransition({
  from: "receiving",
  on: "fps",
  to: (state, event) => ({
    next: state,
    effects: Array.from(
      state.connections,
      (connection): ReceiverEffect => ({
        kind: "deliver-fps",
        connection,
        fps: event.fps,
      }),
    ),
  }),
});

const broadcastError = defineTransition({
  from: "receiving",
  on: "error",
  to: (state, event) => ({
    next: state,
    effects: Array.from(
      state.connections,
      (connection): ReceiverEffect => ({
        kind: "deliver-error",
        connection,
        error: event.error,
      }),
    ),
  }),
});

const ignoreFpsWhenIdle = defineTransition({ from: "idle", on: "fps", to: unchanged });
const ignoreErrorWhenIdle = defineTransition({ from: "idle", on: "error", to: unchanged });
/** The receiver may still emit after it was disposed. */
const ignoreFpsWhenReleased = defineTransition({ from: "released", on: "fps", to: unchanged });
const ignoreErrorWhenReleased = defineTransition({ from: "released", on: "error", to: unchanged });

/** The shared receiver's state diagram. Every pair not listed here throws. */
const RECEIVER_TRANSITIONS = [
  forwardWhenIdle,
  forwardWhileReceiving,
  refuseWhenReleased,
  startOnFirstAttach,
  joinWhileReceiving,
  refuseAfterRelease,
  ignoreDetachWhenIdle,
  leaveWhileReceiving,
  ignoreDetachWhenReleased,
  releaseIdle,
  releaseReceiving,
  ignoreReleaseWhenReleased,
  broadcastFps,
  broadcastError,
  ignoreFpsWhenIdle,
  ignoreErrorWhenIdle,
  ignoreFpsWhenReleased,
  ignoreErrorWhenReleased,
] as const;

export const reduceReceiver = createReducer("shared receiver", RECEIVER_TRANSITIONS);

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
    receiver.on("error", (error) => this.dispatch({ kind: "error", error }));
  }

  /** The only place that assigns the state; effects run in order after it. */
  dispatch(event: ReceiverEvent): void {
    const { next, effects } = reduceReceiver(this.state, event);
    this.state = next;
    for (const effect of effects) {
      this.run(effect);
    }
  }

  private run(effect: ReceiverEffect): void {
    switch (effect.kind) {
      case "forward":
        this.dispatch({
          kind: "admit",
          connection: effect.connection,
          forward: effect.receiver.forwardFrames(effect.target, effect.options),
        });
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
      default: {
        const _exhaustive: never = effect;
        throw new Error(`unhandled receiver effect: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }
}
