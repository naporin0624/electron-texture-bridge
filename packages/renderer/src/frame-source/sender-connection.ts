import { notifyForwardObserver } from "../forward-status";
import type { FrameForward } from "../types";
import type { SharedReceiver } from "./shared-receiver";
import { createReducer, transitionsOf } from "./transition";
import type { FrameSourceConnectOptions } from "./types";

/**
 * A connection's lifecycle: `pending` (built by `connect()`, its forward not
 * attached yet) → `attached` (holds its `forwardFrames` registration) →
 * `detached` (disposed, or its receiver released; holds nothing and
 * receives nothing). Modelled in specs/frame_source_sender.qnt.
 */
export type ConnectionPhase =
  | { readonly phase: "pending" }
  | { readonly phase: "attached"; readonly forward: FrameForward }
  | { readonly phase: "detached" };

export type ConnectionEvent =
  /** The receiver's `forwardFrames` returned (follow-up of its `forward` effect) */
  | { readonly kind: "forwarded"; readonly forward: FrameForward }
  /** The user disposed the handle */
  | { readonly kind: "dispose" }
  /** The shared receiver released, or refused, this connection */
  | { readonly kind: "sever" }
  | { readonly kind: "fps"; readonly fps: number }
  | { readonly kind: "error"; readonly error: Error };

export type ConnectionEffect =
  | { readonly kind: "dispose-forward"; readonly forward: FrameForward }
  /** Tell the shared receiver this connection detached */
  | { readonly kind: "leave" }
  | { readonly kind: "notify-fps"; readonly fps: number }
  | { readonly kind: "notify-error"; readonly error: Error };

const defineTransition = transitionsOf<ConnectionPhase, ConnectionEvent, ConnectionEffect>();

const DETACHED: ConnectionPhase = { phase: "detached" };

const attachForward = defineTransition({
  from: "pending",
  on: "forwarded",
  to: (_state, event) => ({ next: { phase: "attached", forward: event.forward }, effects: [] }),
});

/** A released receiver refused the connection before any forward existed. */
const severPending = defineTransition({
  from: "pending",
  on: "sever",
  to: () => ({ next: DETACHED, effects: [] }),
});

/** A forward that arrives after the connection was severed is disposed at once. */
const disposeLateForward = defineTransition({
  from: "detached",
  on: "forwarded",
  to: (state, event) => ({
    next: state,
    effects: [{ kind: "dispose-forward", forward: event.forward }],
  }),
});

const detachOnDispose = defineTransition({
  from: "attached",
  on: "dispose",
  to: (state) => ({
    next: DETACHED,
    effects: [{ kind: "dispose-forward", forward: state.forward }, { kind: "leave" }],
  }),
});

const severAttached = defineTransition({
  from: "attached",
  on: "sever",
  to: (state) => ({
    next: DETACHED,
    effects: [{ kind: "dispose-forward", forward: state.forward }],
  }),
});

const notifyFps = defineTransition({
  from: "attached",
  on: "fps",
  to: (state, event) => ({ next: state, effects: [{ kind: "notify-fps", fps: event.fps }] }),
});

const notifyError = defineTransition({
  from: "attached",
  on: "error",
  to: (state, event) => ({ next: state, effects: [{ kind: "notify-error", error: event.error }] }),
});

/** A second `dispose()` (or one after the receiver released) does nothing. */
const ignoreDisposeWhenDetached = defineTransition({
  from: "detached",
  on: "dispose",
  to: (state) => ({ next: state, effects: [] }),
});

/** Released while the user's own dispose was still running. */
const ignoreSeverWhenDetached = defineTransition({
  from: "detached",
  on: "sever",
  to: (state) => ({ next: state, effects: [] }),
});

/** Detached by an earlier callback of the same broadcast. */
const dropFpsWhenDetached = defineTransition({
  from: "detached",
  on: "fps",
  to: (state) => ({ next: state, effects: [] }),
});

const dropErrorWhenDetached = defineTransition({
  from: "detached",
  on: "error",
  to: (state) => ({ next: state, effects: [] }),
});

/** The connection's state diagram. Every pair not listed here throws. */
const CONNECTION_TRANSITIONS = [
  attachForward,
  severPending,
  disposeLateForward,
  detachOnDispose,
  severAttached,
  notifyFps,
  notifyError,
  ignoreDisposeWhenDetached,
  ignoreSeverWhenDetached,
  dropFpsWhenDetached,
  dropErrorWhenDetached,
] as const;

export const reduceConnection = createReducer("sender connection", CONNECTION_TRANSITIONS);

/** One `connect()`: a `forwardFrames` registration on a shared receiver. */
export class SenderConnection implements FrameForward {
  private readonly shared: SharedReceiver;
  private readonly options: FrameSourceConnectOptions;
  private state: ConnectionPhase = { phase: "pending" };

  constructor(shared: SharedReceiver, options: FrameSourceConnectOptions) {
    this.shared = shared;
    this.options = options;
  }

  get active(): boolean {
    switch (this.state.phase) {
      case "attached":
        return this.state.forward.active;
      case "pending":
      case "detached":
        return false;
      // mutator-disable: exhaustive never default; ConnectionPhase / ConnectionEffect are built only inside this module by reduceConnection (not exported from the package entry points), and TS rejects a missing case
      default: {
        const _exhaustive: never = this.state;
        throw new Error(`unhandled connection state: ${JSON.stringify(_exhaustive)}`);
      }
      // mutator-enable
    }
  }

  /** Detach and tell the shared receiver; the last one out releases it. Idempotent. */
  dispose(): void {
    this.dispatch({ kind: "dispose" });
  }

  /** The only place that assigns the state; effects run in order after it. */
  dispatch(event: ConnectionEvent): void {
    const { next, effects } = reduceConnection(this.state, event);
    this.state = next;
    for (const effect of effects) {
      this.run(effect);
    }
  }

  private run(effect: ConnectionEffect): void {
    switch (effect.kind) {
      case "dispose-forward":
        effect.forward.dispose();
        return;
      case "leave":
        this.shared.dispatch({ kind: "detach", connection: this });
        return;
      // Observers are best-effort, like onStatus: a throw is logged and
      // swallowed so the broadcast still reaches the other connections.
      case "notify-fps":
        notifyForwardObserver(() => this.options.onFps?.(effect.fps), "frame source onFps");
        return;
      case "notify-error":
        notifyForwardObserver(() => this.options.onError?.(effect.error), "frame source onError");
        return;
      // mutator-disable: exhaustive never default; ConnectionPhase / ConnectionEffect are built only inside this module by reduceConnection (not exported from the package entry points), and TS rejects a missing case
      default: {
        const _exhaustive: never = effect;
        throw new Error(`unhandled connection effect: ${JSON.stringify(_exhaustive)}`);
      }
      // mutator-enable
    }
  }
}
