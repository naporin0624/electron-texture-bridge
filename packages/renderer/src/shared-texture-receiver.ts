/**
 * Shared-texture (zero-copy GPU) receiver bridge.
 *
 * Receives frames from the native addon — pushed via `onSharedTexture()`
 * (`mode: "push"`) or polled via `receiveSharedTexture()` (`mode: "poll"`) —
 * and fans each one out to every registered target renderer via Electron's
 * `sharedTexture.importSharedTexture` + `sendSharedTexture` pair (available
 * in Electron 40+). A frame is imported once, however many targets receive
 * it.
 *
 * Main process only.
 */

import { EventEmitter } from "events";
import { sharedTexture } from "electron";
import type { WebContents } from "electron";
import { TextureReceiver, closeNativeHandle } from "@napolab/texture-bridge-core";
import type { SharedTextureFrame } from "@napolab/texture-bridge-core";
import { importTexture } from "@napolab/texture-bridge-core/electron";
import type { ForwardDefect } from "@napolab/texture-bridge-core/electron";
import { Result, ResultAsync, ok, err, okAsync } from "neverthrow";
import {
  FrameReceiveError,
  ReceiverStoppedError,
  TextureDeliveryError,
  TextureImportError,
  UnsupportedPixelFormatError,
} from "./errors";
import { FpsCounter } from "./fps-counter";
import { notifyForwardObserver, toForwardStatus, unhookDestroyedListener } from "./forward-status";
import {
  IDLE_SLOT,
  MAX_CONSECUTIVE_TICK_ERRORS,
  reduceReceiver,
  reduceSlot,
} from "./shared-texture-receiver-phase";
import type {
  ReceiverEffect,
  ReceiverEvent,
  ReceiverPhase,
  SlotEvent,
  SlotPhase,
} from "./shared-texture-receiver-phase";
import { toError } from "./to-error";
import type { ForwardStatus, FrameForward, FrameForwardOptions } from "./types";

/**
 * Safely release the caller's reference on a native shared-texture handle
 * minted by the native receiver (`receiveSharedTexture` / `onSharedTexture`).
 *
 * Every such handle must be released exactly once, whether or not it was
 * imported: Electron's `importSharedTexture` never takes ownership — it
 * `DuplicateHandle`s the NT handle (Windows) or retains the IOSurface (macOS)
 * into its own reference — so releasing right after the import call returns
 * is safe. Any throw here would break the bridge poll loop, so we log and
 * swallow.
 */
const releaseNativeHandle = (handle: Buffer): void => {
  try {
    closeNativeHandle(handle);
  } catch (releaseErr) {
    console.error("[shared-texture] closeNativeHandle threw:", releaseErr);
  }
};

/**
 * Pixel formats the native receiver ever emits and that Electron's
 * `sharedTexture.importSharedTexture` accepts. Kept in lockstep with
 * `dxgi_format_to_pixel_format` (Windows) and `SharedIoSurfaceInfo::
 * pixel_format_string` (macOS). Anything outside this set is rejected before
 * reaching the Electron API to avoid smuggling invalid strings through an
 * `as` cast.
 */
type SharedTexturePixelFormat = "bgra" | "rgba" | "rgbaf16";

const VALID_PIXEL_FORMATS: readonly SharedTexturePixelFormat[] = ["bgra", "rgba", "rgbaf16"];

const isValidPixelFormat = (value: string): value is SharedTexturePixelFormat => {
  return VALID_PIXEL_FORMATS.some((format) => format === value);
};

/**
 * Throwable native/Electron calls, each bound once to a named
 * `Result.fromThrowable` wrapper (arguments are forwarded — no per-call
 * wrapping, no IIFE-style immediate invocation).
 */
const safeReceiveSharedTexture = Result.fromThrowable(
  (receiver: InstanceType<typeof TextureReceiver>) => receiver.receiveSharedTexture(),
  (cause) => new FrameReceiveError(toError(cause).message, { cause }),
);

const safeSubscribeSharedTexture = Result.fromThrowable(
  (
    receiver: InstanceType<typeof TextureReceiver>,
    callback: (frame: SharedTextureFrame) => void,
    onError: (error: Error) => void,
  ) => receiver.onSharedTexture(callback, onError),
  (cause) => new FrameReceiveError(toError(cause).message, { cause }),
);

/**
 * Drop the native push subscription. Must always run on stop/dispose — while
 * subscribed, the native threadsafe function keeps the event loop alive. A
 * throw here (receiver already stopped) leaves nothing to release, so it is
 * logged and swallowed like `releaseNativeHandle`.
 */
const unsubscribeSharedTexture = (receiver: InstanceType<typeof TextureReceiver>): void => {
  try {
    receiver.onSharedTexture(null);
  } catch (unsubscribeErr) {
    console.error("[shared-texture] onSharedTexture(null) threw:", unsubscribeErr);
  }
};

const safeImportSharedTexture = Result.fromThrowable(
  importTexture,
  (cause) => new TextureImportError(toError(cause).message, { cause }),
);

/**
 * Send one imported texture to one frame WITHOUT releasing it — unlike
 * `sendImportedTexture` from core, which releases in `finally`. Fan-out
 * shares one imported texture across several sends, so the release is owned
 * by {@link SharedImport} instead. `async` so a synchronous throw from
 * `sendSharedTexture` becomes a rejection the caller's `fromPromise` maps.
 */
const sendRetainedTexture = async (
  frame: NonNullable<WebContents["mainFrame"]>,
  imported: Electron.SharedTextureImported,
  extraArgs: readonly unknown[],
): Promise<void> => {
  await sharedTexture.sendSharedTexture({ frame, importedSharedTexture: imported }, ...extraArgs);
};

/**
 * Run every step even when an earlier one throws, then rethrow: a single
 * throw as is, several as one `AggregateError` in step order. No throw is
 * swallowed.
 */
const runEach = (steps: ReadonlyArray<() => void>): void => {
  const errors = steps.flatMap((step) => {
    try {
      step();
      return [];
    } catch (error) {
      return [error];
    }
  });
  if (errors.length === 0) return;
  const [only] = errors;
  if (errors.length === 1) throw only;
  throw new AggregateError(errors, "several steps threw");
};

/**
 * One imported texture shared by every send of one frame, refcounted so the
 * main-process reference (`imported.release()`) is dropped exactly once,
 * after every send and every queued reference for it has settled.
 *
 * Electron 40 refcounts renderer frames per imported texture, but the main
 * reference must outlive every in-flight `sendSharedTexture` — releasing it
 * while a send is still pending frees the texture before the renderer side
 * registers its own reference.
 *
 * Starts with one reference owned by the creator (the fan-out loop), which
 * guarantees the release fires even if no send was dispatched.
 */
class SharedImport {
  private refs = 1;
  private delivered = false;
  readonly imported: Electron.SharedTextureImported;

  constructor(imported: Electron.SharedTextureImported) {
    this.imported = imported;
  }

  retain(): SharedImport {
    this.refs += 1;
    return this;
  }

  release(): void {
    if (this.refs === 0) return;
    this.refs -= 1;
    if (this.refs === 0) this.imported.release();
  }

  /** `true` only for the first successful send of this frame (FPS bookkeeping). */
  markDelivered(): boolean {
    if (this.delivered) return false;
    this.delivered = true;
    return true;
  }
}

/**
 * Per-target delivery state shared by both registration kinds. `delivery`
 * gives every target its own latest-wins slot (`SlotPhase`, driven only by
 * `reduceSlot`): while its send is in flight, only the newest frame is kept
 * (as a reference to that frame's {@link SharedImport}); a slow target drops
 * its own frames without holding back the others.
 */
interface DeliverySlot {
  readonly target: WebContents;
  readonly extraArgs: readonly unknown[];
  delivery: SlotPhase<SharedImport>;
}

/**
 * The `target` passed to `createSharedTextureReceiver`. Keeps the legacy
 * contract: send failures surface on `"error"` and count toward the circuit
 * breaker, and a destroyed target is skipped per frame (no `"destroyed"`
 * listener — the legacy option never subscribed to one).
 */
interface PrimarySlot extends DeliverySlot {
  readonly kind: "primary";
}

/**
 * One `forwardFrames` registration. Best-effort like
 * `TextureBridge.forwardFrames`: failures surface only through `onStatus`,
 * deduped by `lastStatus`, and never touch `"error"` or the breaker.
 */
interface ForwardSlot extends DeliverySlot {
  readonly kind: "forward";
  readonly onStatus?: (status: ForwardStatus) => void;
  readonly onDestroyed: () => void;
  /** Last reported state, or `null` before the first frame settles. */
  lastStatus: "ok" | ForwardDefect["reason"] | null;
}

type TargetSlot = PrimarySlot | ForwardSlot;

/** The values the bridge's reducers carry. */
type BridgeValues = {
  readonly timer: ReturnType<typeof setInterval>;
  readonly frame: SharedTextureFrame;
  readonly slot: TargetSlot;
  readonly forward: ForwardSlot;
  readonly shared: SharedImport;
};

const isLive = (slot: TargetSlot): boolean => !slot.target.isDestroyed();

const isBusy = (slot: TargetSlot): boolean => slot.delivery.phase === "sending";

/**
 * Where one received frame goes: nowhere (no new frame), released unimported
 * (no live target), held (every live target busy), or imported once and
 * fanned out to `live`.
 */
type FrameRoute =
  | { readonly kind: "none" }
  | { readonly kind: "untargeted"; readonly frame: SharedTextureFrame }
  | { readonly kind: "held"; readonly frame: SharedTextureFrame }
  | {
      readonly kind: "fan-out";
      readonly shared: SharedImport;
      readonly live: readonly TargetSlot[];
    };

const NO_FRAME: FrameRoute = { kind: "none" };

const INERT_FORWARD: FrameForward = { dispose: () => {}, active: false };

/**
 * How the bridge obtains frames from the native receiver.
 *
 * - `"push"`: the native side stages each frame on the GPU as soon as the
 *   sender publishes it and calls back on the JS thread — no per-frame
 *   synchronous GPU wait, no poll latency. Delivery is latest-wins per
 *   target: while a target's send is in flight only the newest frame is
 *   kept for it, older ones are released.
 * - `"poll"`: a `setInterval` calls `receiveSharedTexture()` every
 *   `pollIntervalMs`; ticks that land while every target's send is in flight
 *   are dropped.
 */
export type SharedTextureReceiveMode = "push" | "poll";

/**
 * Runtime check for {@link SharedTextureReceiveMode}. The option is typed, but
 * plain JS callers (or a cast) can pass any value, and `start()` must not be
 * the first place that notices.
 */
const isReceiveMode = (value: unknown): value is SharedTextureReceiveMode =>
  value === "push" || value === "poll";

/** Push where the native addon supports it (Syphon / Spout), poll elsewhere. */
const resolveDefaultMode = (platform: NodeJS.Platform): SharedTextureReceiveMode => {
  switch (platform) {
    case "darwin":
    case "win32":
      return "push";
    default:
      return "poll";
  }
};

export interface SharedTextureReceiverOptions {
  readonly senderName: string;
  readonly appName?: string;
  readonly serverUuid?: string;
  /**
   * Frame acquisition mode. Defaults to `"push"` on macOS and Windows,
   * `"poll"` elsewhere. If subscribing to pushed frames fails at `start()`,
   * the bridge emits the `FrameReceiveError` on `"error"` and falls back to
   * polling.
   */
  readonly mode?: SharedTextureReceiveMode;
  /**
   * Polling interval in ms. Defaults to 16 (~60 fps). Only used in `"poll"`
   * mode (including the push-subscription fallback); ignored while pushing.
   */
  readonly pollIntervalMs?: number;
  /**
   * Primary target WebContents to deliver frames to. The bridge forwards to
   * `target.mainFrame` via `sharedTexture.sendSharedTexture`; its send
   * failures surface on `"error"` and count toward the circuit breaker.
   *
   * Optional: omit it to build a target-less receiver and register every
   * destination with {@link SharedTextureReceiverBridge.forwardFrames}. With
   * no live target, frames are not imported at all.
   */
  readonly target?: WebContents;
  /**
   * Optional extra positional arguments that are forwarded to the renderer
   * process's `setSharedTextureReceiver` callback alongside the imported
   * texture (via Electron's `sendSharedTexture(..., ...args)` varargs).
   * Applies to the primary `target` only.
   */
  readonly extraArgs?: readonly unknown[];
  /**
   * Whether the receive path should apply a vertical flip when staging the
   * frame for `importSharedTexture`. Defaults to `true` on macOS — matches
   * the historical behavior shipped in the macOS receiver, suitable when
   * the consumer expects Y-DOWN image-coord layout (`drawImage(VideoFrame)`,
   * WebGPU `importExternalTexture`).
   *
   * Pass `false` when the upstream Syphon source already publishes the
   * orientation Electron's `importSharedTexture` expects — e.g. if the
   * sender lives in another Electron window that publishes via this same
   * library and does not need an additional flip on receive.
   *
   * No-op on Windows (Spout's receive path does not have a flip stage).
   */
  readonly flipY?: boolean;
}

export interface SharedTextureReceiverBridgeEvents {
  fps: [fps: number];
  error: [error: Error];
  disposed: [];
}

export interface SharedTextureReceiverBridge {
  on<K extends keyof SharedTextureReceiverBridgeEvents>(
    event: K,
    listener: (...args: SharedTextureReceiverBridgeEvents[K]) => void,
  ): this;
  off<K extends keyof SharedTextureReceiverBridgeEvents>(
    event: K,
    listener: (...args: SharedTextureReceiverBridgeEvents[K]) => void,
  ): this;
  once<K extends keyof SharedTextureReceiverBridgeEvents>(
    event: K,
    listener: (...args: SharedTextureReceiverBridgeEvents[K]) => void,
  ): this;

  start(): void;
  stop(): void;
  dispose(): void;
  [Symbol.dispose](): void;
  readonly isDisposed: boolean;
  /**
   * Live-toggle the receive-side Y-flip pass without recreating the
   * receiver. Same semantics as the constructor `flipY` option. No-op on
   * Windows.
   */
  setFlipY(flip: boolean): void;
  /**
   * Register another `WebContents` to receive every frame of this source —
   * one native receive and one import per frame, however many targets
   * there are. Same contract as `TextureBridge.forwardFrames`: best-effort
   * (failures are reported only through {@link FrameForwardOptions.onStatus},
   * never on `"error"`, and never trip the circuit breaker), auto-unregisters
   * when `target` is destroyed, `dispose()` is idempotent.
   *
   * Each target has its own latest-wins slot, so a slow renderer only drops
   * its own frames. Calling this after the receiver has been disposed — or
   * against an already-destroyed `target` — returns an inert
   * {@link FrameForward} (`active: false`, no-op `dispose()`).
   */
  forwardFrames(target: WebContents, options?: FrameForwardOptions): FrameForward;
}

class SharedTextureReceiverBridgeImpl extends EventEmitter implements SharedTextureReceiverBridge {
  private receiver: InstanceType<typeof TextureReceiver>;
  /** Every registered destination: the optional primary and each forward. */
  private readonly slots = new Set<TargetSlot>();
  private fpsCounter = new FpsCounter();
  /** The lifecycle. Only `_dispatch` assigns it. */
  private _phase: ReceiverPhase<BridgeValues> = { phase: "idle", errors: 0 };
  private pollIntervalMs: number;
  private readonly mode: SharedTextureReceiveMode;

  constructor(
    receiver: InstanceType<typeof TextureReceiver>,
    target: WebContents | undefined,
    extraArgs: readonly unknown[],
    pollIntervalMs: number,
    mode: SharedTextureReceiveMode,
  ) {
    super();
    this.receiver = receiver;
    this.pollIntervalMs = pollIntervalMs;
    this.mode = mode;
    if (target) {
      this.slots.add({ kind: "primary", target, extraArgs, delivery: IDLE_SLOT });
    }
  }

  get isDisposed(): boolean {
    return this._phase.phase === "disposed";
  }

  start(): void {
    this._dispatch({ kind: "start" });
  }

  stop(): void {
    this._dispatch({ kind: "stop" });
  }

  dispose(): void {
    this._dispatch({ kind: "dispose" });
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  setFlipY(flip: boolean): void {
    this._dispatch({ kind: "set-flip-y", flip });
  }

  forwardFrames(target: WebContents, options?: FrameForwardOptions): FrameForward {
    // A target whose "destroyed" event already fired could never self-prune:
    // refuse it with an inert handle whose `active: false` makes the refusal
    // visible. A disposed receiver refuses through its reducer row below.
    if (target.isDestroyed()) return INERT_FORWARD;

    // `slot` closes over itself via `onDestroyed` — safe: the closure only
    // runs once `target` fires "destroyed", long after the assignment.
    const slot: ForwardSlot = {
      kind: "forward",
      target,
      extraArgs: options?.extraArgs ?? [],
      onStatus: options?.onStatus,
      onDestroyed: (): void => {
        this._removeSlot(slot);
      },
      lastStatus: null,
      delivery: IDLE_SLOT,
    };
    this._dispatch({ kind: "add-target", forward: slot });

    // Membership is liveness; captured as a local because an object-literal
    // getter does not inherit the enclosing `this`.
    const slots = this.slots;
    if (!slots.has(slot)) return INERT_FORWARD;

    return {
      dispose: () => {
        this._removeSlot(slot);
        unhookDestroyedListener(slot);
      },
      get active(): boolean {
        return slots.has(slot);
      },
    };
  }

  /**
   * The driver: the only place the phase is assigned. The phase is assigned
   * before any effect runs, so an effect that re-enters (an `"error"`
   * listener calling `stop()` or `start()`, a follow-up event) sees it.
   */
  private _dispatch(event: ReceiverEvent<BridgeValues>): void {
    const { next, effects } = reduceReceiver(this._phase, event);
    this._phase = next;
    for (const effect of effects) this._runEffect(effect);
  }

  /**
   * `_dispatch` for native callbacks and the poll timer: a throw (an
   * `"error"` emit with no listener) becomes a rejected promise instead of a
   * throw into the caller.
   */
  private async _dispatchDetached(event: ReceiverEvent<BridgeValues>): Promise<void> {
    this._dispatch(event);
  }

  private _runEffect(effect: ReceiverEffect<BridgeValues>): void {
    switch (effect.kind) {
      case "reset-fps":
        this.fpsCounter.reset();
        return;
      case "open-source":
        this._openSource();
        return;
      case "create-timer":
        this._createTimer();
        return;
      case "clear-timer":
        clearInterval(effect.timer);
        return;
      case "unsubscribe":
        unsubscribeSharedTexture(this.receiver);
        return;
      case "release-handle":
        releaseNativeHandle(effect.frame.handle);
        return;
      case "drop-queues":
        for (const slot of this.slots) this._slotStep(slot, { kind: "drop" });
        return;
      case "poll":
        this._poll();
        return;
      case "route-frame":
        void this._routeFrame(effect.frame);
        return;
      case "count-fps":
        this._countFPS(effect.shared);
        return;
      case "emit-error":
        this.emit("error", effect.error);
        return;
      case "trip":
        this._announceTrip(effect.error);
        return;
      case "advance-slot":
        this._slotStep(effect.slot, { kind: "advance" });
        return;
      case "finish-slot":
        this._slotStep(effect.slot, { kind: "finish" });
        return;
      case "add-target":
        this.slots.add(effect.forward);
        effect.forward.target.once("destroyed", effect.forward.onDestroyed);
        return;
      case "set-flip-y":
        this.receiver.setFlipY(effect.flip);
        return;
      case "release-targets":
        this._releaseTargets();
        return;
      case "stop-receiver":
        this.receiver.stop();
        return;
      case "emit-disposed":
        this.emit("disposed");
        return;
      case "remove-listeners":
        this.removeAllListeners();
        return;
      // mutator-disable: exhaustive never default; receiver and slot effects, frame routes, send results and target slots are built only inside shared-texture-receiver.ts and shared-texture-receiver-phase.ts, never from public input, and TS rejects a missing case
      default: {
        const _exhaustive: never = effect;
        throw new Error(`unhandled receiver effect: ${JSON.stringify(_exhaustive)}`);
      }
      // mutator-enable
    }
  }

  /** Assign one slot's next phase, then run its effects. */
  private _slotStep(slot: TargetSlot, event: SlotEvent<SharedImport>): void {
    const { next, effects } = reduceSlot(slot.delivery, event);
    slot.delivery = next;
    for (const effect of effects) {
      switch (effect.kind) {
        case "send":
          void this._deliverTo(slot, effect.shared);
          break;
        case "release":
          effect.shared.release();
          break;
        // mutator-disable: exhaustive never default; receiver and slot effects, frame routes, send results and target slots are built only inside shared-texture-receiver.ts and shared-texture-receiver-phase.ts, never from public input, and TS rejects a missing case
        default: {
          const _exhaustive: never = effect;
          throw new Error(`unhandled slot effect: ${JSON.stringify(_exhaustive)}`);
        }
        // mutator-enable
      }
    }
  }

  /**
   * Unhook every forward's "destroyed" listener before clearing — it sits on
   * a caller-owned, possibly long-lived WebContents and would retain this
   * disposed bridge forever.
   */
  private _releaseTargets(): void {
    for (const slot of this.slots) {
      if (slot.kind === "forward") unhookDestroyedListener(slot);
    }
    this.slots.clear();
  }

  /**
   * Unregister one forward: drop its queued frame reference now. An in-flight
   * send still settles and releases its own reference; its outcome is not
   * reported because the slot is no longer registered.
   */
  private _removeSlot(slot: ForwardSlot): void {
    if (!this.slots.delete(slot)) return;
    this._slotStep(slot, { kind: "drop" });
  }

  /** The `open-source` effect: the mode's frame source, reported back as a follow-up event. */
  private _openSource(): void {
    switch (this.mode) {
      case "push":
        this._startPush();
        return;
      case "poll":
        this._createTimer();
        return;
      // mutator-disable: exhaustive never default; mode is public input, but createSharedTextureReceiver throws a TypeError for anything other than push / poll before this class is built (tested), and TS rejects a missing case
      default: {
        const _exhaustive: never = this.mode;
        throw new Error(`unhandled receive mode: ${JSON.stringify(_exhaustive)}`);
      }
      // mutator-enable
    }
  }

  private _createTimer(): void {
    const timer = setInterval(() => {
      void this._dispatchDetached({ kind: "tick" });
    }, this.pollIntervalMs);
    this._dispatch({ kind: "timer-started", timer });
  }

  /**
   * Subscribe to native pushed frames — the single consumer of
   * `_subscribePush()`'s `Result`. A subscription failure (e.g. a native
   * build without push support) becomes `subscribe-failed`, whose row starts
   * the polling fallback and surfaces the error on `"error"`.
   */
  private _startPush(): void {
    this._subscribePush().match(
      () => this._dispatch({ kind: "subscribed" }),
      (error) => this._dispatch({ kind: "subscribe-failed", error }),
    );
  }

  /**
   * Native push callbacks (JS thread). A frame's handle is released exactly
   * once: right after its import attempt (`_prepare`), or unimported when it
   * is superseded, dropped, has no live target, or arrives after stop. A
   * rejection (#220) — the addon dropped new sender frames and reports it
   * once per state change — counts like a poll receive failure while
   * running, with the native error as the `FrameReceiveError` cause.
   */
  private _subscribePush(): Result<void, FrameReceiveError> {
    return safeSubscribeSharedTexture(
      this.receiver,
      (frame) => void this._dispatchDetached({ kind: "frame-pushed", frame }),
      (error) =>
        void this._dispatchDetached({
          kind: "push-rejected",
          error: new FrameReceiveError(error.message, { cause: error }),
        }),
    );
  }

  /** Live targets — registered and not destroyed. */
  private _liveSlots(): TargetSlot[] {
    return [...this.slots].filter(isLive);
  }

  /**
   * The `poll` effect (one timer tick in Polling) — the single consumer of
   * `_receiveFrame()`'s `Result`.
   *
   * Drop-latest: if every live target's send is still in flight, there is no
   * native receive at all. That keeps imported-texture references bounded
   * and prevents frame pile-up when renderers are slow.
   *
   * The receive and the routing chain into one `Result` and are matched once:
   * a receive failure counts toward the breaker, an import failure is a
   * frame-level error (forward statuses first).
   */
  private _poll(): void {
    const live = this._liveSlots();
    if (live.length > 0 && live.every(isBusy)) return;
    this._receiveFrame()
      .andThen((frame) => (frame === null ? ok(NO_FRAME) : this._route(frame, live)))
      .match(
        (route) => this._take(route),
        (error) => this._recordPollError(error, live),
      );
  }

  private _recordPollError(
    error: FrameReceiveError | UnsupportedPixelFormatError | TextureImportError,
    live: readonly TargetSlot[],
  ): void {
    if (error instanceof FrameReceiveError) {
      this._dispatch({ kind: "failed", error });
      return;
    }
    this._recordFrameError(error, live);
  }

  /**
   * The `route-frame` effect for a pushed or held frame: consumes
   * `_route`'s `Result` with `match` (`_poll` consumes it through
   * `andThen` instead).
   *
   * `async` only so an `"error"` emit with no listener becomes a rejected
   * promise instead of a throw into the caller.
   */
  private async _routeFrame(frame: SharedTextureFrame): Promise<void> {
    const live = this._liveSlots();
    this._route(frame, live).match(
      (route) => this._take(route),
      (error) => this._recordFrameError(error, live),
    );
  }

  /**
   * Decide where one received frame goes (push and poll share this): no live
   * target → release it unimported; every live target busy → hold it
   * unimported (latest-wins); otherwise import it once for `live`.
   */
  private _route(
    frame: SharedTextureFrame,
    live: readonly TargetSlot[],
  ): Result<FrameRoute, UnsupportedPixelFormatError | TextureImportError> {
    if (live.length === 0) return ok({ kind: "untargeted", frame });
    if (live.every(isBusy)) return ok({ kind: "held", frame });
    return this._prepare(frame).map(
      (imported): FrameRoute => ({ kind: "fan-out", shared: new SharedImport(imported), live }),
    );
  }

  private _take(route: FrameRoute): void {
    switch (route.kind) {
      case "none":
        return;
      case "untargeted":
        releaseNativeHandle(route.frame.handle);
        return;
      case "held":
        this._dispatch({ kind: "frame-held", frame: route.frame });
        return;
      case "fan-out":
        this._fanOut(route.shared, route.live);
        return;
      // mutator-disable: exhaustive never default; receiver and slot effects, frame routes, send results and target slots are built only inside shared-texture-receiver.ts and shared-texture-receiver-phase.ts, never from public input, and TS rejects a missing case
      default: {
        const _exhaustive: never = route;
        throw new Error(`unhandled frame route: ${JSON.stringify(_exhaustive)}`);
      }
      // mutator-enable
    }
  }

  /**
   * Hand one imported frame to every live target: idle targets send it now,
   * busy ones queue a reference to it (superseding their older queued
   * frame). The creator reference is dropped last, so the imported texture
   * is released exactly once, when the final send or queued reference goes.
   */
  private _fanOut(shared: SharedImport, live: readonly TargetSlot[]): void {
    for (const slot of live) {
      this._slotStep(slot, { kind: "offer", shared: shared.retain() });
    }
    shared.release();
  }

  /**
   * A frame-level failure (unsupported pixel format, import throw): reported
   * to every live forward's `onStatus` as `import-failed`, then counted and
   * emitted on `"error"`. Statuses go first because an `"error"` emit with no
   * listener throws.
   */
  private _recordFrameError(
    error: UnsupportedPixelFormatError | TextureImportError,
    live: readonly TargetSlot[],
  ): void {
    for (const slot of live) {
      if (slot.kind === "forward")
        this._settleForward(slot, { reason: "import-failed", cause: error });
    }
    this._dispatch({ kind: "failed", error });
  }

  /**
   * Send one frame to one target and consume the outcome. Owns one
   * reference on `shared` for the duration of the send and releases it on
   * every outcome — including after dispose. The slot stays `sending` (its
   * queued frame with it) until `send-settled`, so a stop, trip or
   * unregister during the settle still finds and drops that queue.
   *
   * Releasing the import and consuming the outcome can both throw (a native
   * release failure; `"error"` / `"fps"` listeners, or an `"error"` emit with
   * no listener). Each step runs even when an earlier one threw: a throwing
   * release does not hide the outcome from FPS / the breaker / `onStatus`
   * (#175), and `send-settled` still runs, so the target's queued frame is
   * not stranded (#171). The throw still rejects this call (#165) — one
   * throw as is, two as an `AggregateError` of `[release, settle]`.
   */
  private async _deliverTo(slot: TargetSlot, shared: SharedImport): Promise<void> {
    const sent = await this._send(slot, shared.imported);
    try {
      runEach([() => shared.release(), () => this._settleSend(slot, shared, sent)]);
    } finally {
      this._dispatch({ kind: "send-settled", slot });
    }
  }

  /**
   * Consume one send's `Result` — the single place a send outcome becomes
   * a `delivered` / `failed` event (primary) or `onStatus` (forward). Once
   * disposed, the reducer ignores both events and no forward is registered.
   */
  private _settleSend(
    slot: TargetSlot,
    shared: SharedImport,
    sent: Result<SendResult, TextureDeliveryError>,
  ): void {
    sent.match(
      (result) => {
        switch (result) {
          case "delivered":
            // Forward status first: `delivered` emits `"fps"`, and a
            // throwing listener must not swallow the recovery (#169).
            if (slot.kind === "forward") this._settleForward(slot, undefined);
            this._dispatch({ kind: "delivered", shared });
            return;
          case "skipped":
            // Not a failure (destroyed target / no mainFrame). Neither counts
            // toward nor resets the breaker, and does not tick FPS.
            if (slot.kind === "forward") this._settleForward(slot, { reason: "target-destroyed" });
            return;
          // mutator-disable: exhaustive never default; receiver and slot effects, frame routes, send results and target slots are built only inside shared-texture-receiver.ts and shared-texture-receiver-phase.ts, never from public input, and TS rejects a missing case
          default: {
            const _exhaustive: never = result;
            throw new Error(`unhandled send result: ${JSON.stringify(_exhaustive)}`);
          }
          // mutator-enable
        }
      },
      (error) => {
        switch (slot.kind) {
          case "primary":
            this._dispatch({ kind: "failed", error });
            return;
          case "forward":
            this._settleForward(slot, { reason: "send-failed", cause: error });
            return;
          // mutator-disable: exhaustive never default; receiver and slot effects, frame routes, send results and target slots are built only inside shared-texture-receiver.ts and shared-texture-receiver-phase.ts, never from public input, and TS rejects a missing case
          default: {
            const _exhaustive: never = slot;
            throw new Error(`unhandled slot: ${JSON.stringify(_exhaustive)}`);
          }
          // mutator-enable
        }
      },
    );
  }

  /** The `count-fps` effect: tick FPS once per frame (the first target to receive it). */
  private _countFPS(shared: SharedImport): void {
    if (!shared.markDelivered()) return;
    const fps = this.fpsCounter.tick();
    if (fps !== null) this.emit("fps", fps);
  }

  /**
   * Record one frame's outcome for a forward and announce it only when it
   * differs from the last announced one (first success, first failure,
   * change of reason, recovery). An outcome for an unregistered forward is
   * dropped — nobody owns it anymore.
   */
  private _settleForward(slot: ForwardSlot, defect: ForwardDefect | undefined): void {
    if (!this.slots.has(slot)) return;
    const next = defect?.reason ?? "ok";
    if (next === slot.lastStatus) return;
    slot.lastStatus = next;
    const status = toForwardStatus(defect);
    notifyForwardObserver(() => slot.onStatus?.(status), "forwardFrames onStatus");
  }

  /**
   * The `trip` effect, the last of the edge to `tripped`: emit the failure
   * that tripped the breaker, then announce `ReceiverStoppedError`. Does NOT
   * dispose — releasing native resources is the caller's responsibility.
   *
   * If emitting the triggering error throws (a listener throws, or there is
   * no `"error"` listener), the shutdown error is still announced before the
   * original throw propagates, so the stop is never silent (#172).
   *
   * A listener of the shutdown error may call `start()` before that emit
   * returns (the frame source plugins restart a stopped receiver when a
   * connection rejoins, #176), so nothing runs after it.
   */
  private _announceTrip(error: Error): void {
    try {
      this.emit("error", error);
    } catch (triggerThrow) {
      this._announceStopAfterThrow();
      throw triggerThrow;
    }
    this.emit("error", new ReceiverStoppedError(MAX_CONSECUTIVE_TICK_ERRORS));
  }

  /**
   * Announce the breaker stop while the triggering error's throw is about to
   * propagate. The triggering throw stays the one this call surfaces; if the
   * announcement throws too (e.g. still no `"error"` listener), that throw
   * surfaces separately as an unhandled rejection instead of replacing it —
   * neither is swallowed (the #165 decision: listener throws are not caught).
   */
  private _announceStopAfterThrow(): void {
    try {
      this.emit("error", new ReceiverStoppedError(MAX_CONSECUTIVE_TICK_ERRORS));
    } catch (announceThrow) {
      void Promise.reject(announceThrow);
    }
  }

  /**
   * Poll the native receiver once. Returns `Ok(frame | null)` on the success
   * channel — `null` means no new frame, not a failure — or the typed
   * `FrameReceiveError` on the `Err` side. A pure producer: consumption
   * happens once, in `_poll`.
   */
  private _receiveFrame(): Result<SharedTextureFrame | null, FrameReceiveError> {
    return safeReceiveSharedTexture(this.receiver);
  }

  /**
   * Validate the frame's pixel format and import it into Electron, then
   * release the native handle on BOTH outcomes. `importSharedTexture` never
   * takes ownership — it holds its own duplicated NT HANDLE / retained
   * IOSurface — so the receiver's reference must be released exactly once
   * after the import attempt, success or failure; skipping it leaks one NT
   * HANDLE / IOSurface retain per frame. `andTee` / `orTee` tap each side and
   * pass it through unchanged; exactly one of them runs.
   */
  private _prepare(
    frame: SharedTextureFrame,
  ): Result<Electron.SharedTextureImported, UnsupportedPixelFormatError | TextureImportError> {
    return this._validate(frame)
      .andThen((textureInfo) => safeImportSharedTexture(textureInfo))
      .andTee(() => releaseNativeHandle(frame.handle))
      .orTee(() => releaseNativeHandle(frame.handle));
  }

  /** Reject unknown pixel formats; wrap the raw handle for Electron. */
  private _validate(
    frame: SharedTextureFrame,
  ): Result<Electron.SharedTextureImportTextureInfo, UnsupportedPixelFormatError> {
    if (!isValidPixelFormat(frame.pixelFormat)) {
      return err(new UnsupportedPixelFormatError(frame.pixelFormat, VALID_PIXEL_FORMATS));
    }
    const handle =
      process.platform === "win32" ? { ntHandle: frame.handle } : { ioSurface: frame.handle };
    return ok({
      codedSize: { width: frame.width, height: frame.height },
      handle,
      pixelFormat: frame.pixelFormat,
    });
  }

  /**
   * Send one imported texture to one target. Never releases `imported` —
   * the caller's {@link SharedImport} reference owns that. A destroyed
   * target or missing mainFrame is `"skipped"`. A rejection after dispose
   * is still an `Err`; the disposed rows ignore it.
   */
  private _send(
    slot: TargetSlot,
    imported: Electron.SharedTextureImported,
  ): ResultAsync<SendResult, TextureDeliveryError> {
    if (slot.target.isDestroyed()) return okAsync("skipped");
    const targetFrame = slot.target.mainFrame;
    if (!targetFrame) return okAsync("skipped");
    return ResultAsync.fromPromise(
      sendRetainedTexture(targetFrame, imported, slot.extraArgs),
      (cause) => new TextureDeliveryError(toError(cause).message, { cause }),
    ).map((): SendResult => "delivered");
  }
}

/**
 * `Ok` outcome of a single per-target `_send()` call — pipeline failures
 * (invalid pixel format, `importSharedTexture` throw, `sendSharedTexture`
 * rejection) ride the `Err` channel instead.
 *
 * - `"delivered"`: frame reached `sendSharedTexture` and resolved. Resets the
 *   circuit-breaker counter and ticks FPS (once per frame).
 * - `"skipped"`: an expected non-error path (target webContents destroyed, no
 *   mainFrame). Neither counts nor resets.
 */
type SendResult = "delivered" | "skipped";

/**
 * Create a shared-texture receiver bridge.
 *
 * The returned bridge receives Spout/Syphon frames — pushed by the native side
 * (`mode: "push"`, default on macOS / Windows) or polled every
 * `pollIntervalMs` (`mode: "poll"`) — and delivers each frame as a GPU-shared
 * texture to `options.target`'s renderer and to every target registered with
 * `forwardFrames()`, importing each frame once. The renderer must register a
 * handler via `bindSharedTextureReceiver(sharedTexture, { registry }).consume()` from
 * `@napolab/texture-bridge-renderer/client`.
 *
 * @throws {TypeError} `pollIntervalMs` was passed and is not a positive
 * finite number.
 * @throws {TypeError} `mode` was passed and is neither `"push"` nor `"poll"`.
 * @throws when the native `TextureReceiver` cannot be constructed — most
 * commonly no sender is publishing under `senderName` yet.
 *
 * Construction is the only throwing step: `start()` / `stop()` /
 * `dispose()` / `setFlipY()` / `forwardFrames()` never throw, and every
 * per-frame failure arrives on `"error"` as `FrameReceiveError`,
 * `TextureImportError`, `TextureDeliveryError` (primary target only),
 * `UnsupportedPixelFormatError`, or `ReceiverStoppedError` (emitted after 10
 * consecutive failures, which stops the poll timer / push subscription
 * without disposing the bridge). In push mode a failed subscription at
 * `start()` is also emitted as `FrameReceiveError`, after which the bridge
 * falls back to polling.
 *
 * @experimental Requires Electron 40+ `sharedTexture` module.
 */
export const createSharedTextureReceiver = (
  options: SharedTextureReceiverOptions,
): SharedTextureReceiverBridge => {
  const {
    senderName,
    appName,
    serverUuid,
    pollIntervalMs = 16,
    mode = resolveDefaultMode(process.platform),
    target,
    extraArgs = [],
    flipY,
  } = options;

  if (options.pollIntervalMs !== undefined) {
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new TypeError("pollIntervalMs must be a positive finite number");
    }
  }
  if (!isReceiveMode(mode)) {
    throw new TypeError(`mode must be "push" or "poll", got ${JSON.stringify(mode)}`);
  }

  const receiver = new TextureReceiver(senderName, appName, serverUuid);
  if (flipY !== undefined) {
    receiver.setFlipY(flipY);
  }
  return new SharedTextureReceiverBridgeImpl(receiver, target, extraArgs, pollIntervalMs, mode);
};
