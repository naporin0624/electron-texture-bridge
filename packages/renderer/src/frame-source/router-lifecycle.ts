import { createReducer, transitionsOf } from "./transition";
import type { FrameSourcePlugin } from "./types";

/**
 * The router's lifecycle: `open` (owns its plugins until the first
 * `dispose()`) → `disposed` for good; a disposed router refuses
 * `connect()`. Modelled in specs/frame_source_router.qnt.
 */
export type RouterPhase =
  | { readonly phase: "open"; readonly plugins: readonly FrameSourcePlugin[] }
  | { readonly phase: "disposed" };

export type RouterEvent =
  | { readonly kind: "dispose" }
  /** `connect(ref, ...)` is about to route `ref` */
  | { readonly kind: "connect"; readonly ref: string };

export type RouterEffect =
  | { readonly kind: "dispose-plugin"; readonly plugin: FrameSourcePlugin }
  /** Throw `FrameSourceRouterDisposedError` for `ref` instead of routing it */
  | { readonly kind: "refuse-connect"; readonly ref: string };

const defineTransition = transitionsOf<RouterPhase, RouterEvent, RouterEffect>();

/** Dispose every plugin, in reverse registration order. */
const disposeOpen = defineTransition({
  from: "open",
  on: "dispose",
  to: (state) => ({
    next: { phase: "disposed" },
    effects: [...state.plugins]
      .reverse()
      .map((plugin): RouterEffect => ({ kind: "dispose-plugin", plugin })),
  }),
});

/** A second `dispose()` does nothing, even after the first one threw. */
const ignoreDisposeWhenDisposed = defineTransition({
  from: "disposed",
  on: "dispose",
  to: (state) => ({ next: state, effects: [] }),
});

/** An open router routes the ref. */
const allowConnectWhileOpen = defineTransition({
  from: "open",
  on: "connect",
  to: (state) => ({ next: state, effects: [] }),
});

/** A disposed router's plugins are gone: refuse instead of routing. */
const refuseConnectWhenDisposed = defineTransition({
  from: "disposed",
  on: "connect",
  to: (state, event) => ({ next: state, effects: [{ kind: "refuse-connect", ref: event.ref }] }),
});

/** The router's state diagram. Every pair not listed here throws. */
const ROUTER_TRANSITIONS = [
  disposeOpen,
  ignoreDisposeWhenDisposed,
  allowConnectWhileOpen,
  refuseConnectWhenDisposed,
] as const;

export const reduceRouter = createReducer("frame source router", ROUTER_TRANSITIONS);
