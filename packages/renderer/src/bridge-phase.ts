/**
 * Lifecycle of `TextureBridgeImpl` (R8b, #257): the bridge is `Live` or
 * `Disposed`, the native preview tap is `Off | Applied | Polling{timer}`, and
 * sender re-creation in `resize()` is an effect whose outcome comes back as a
 * follow-up event, so the reducer decides between finishing the resize,
 * rolling it back and disposing the bridge.
 *
 * Pure: no I/O. The driver in `bridge.ts` is the only place that assigns the
 * phase and runs the effects, in order.
 *
 * Spec: specs/texture_bridge_resize.qnt (resize / rollback / tap / poll) and
 * specs/texture_bridge_size_correction.qnt (the size correction step).
 */
import type { PreviewFrame, TextureSender } from "@napolab/texture-bridge-core";
import type { WebContents } from "electron";
import type { PreviewManager } from "./preview-manager";
import {
  SETTLE_FRAMES,
  startSizeCorrection,
  stepSizeCorrection,
  type Size,
  type SizeCorrectionState,
} from "./frame-size-correction";
import type {
  FrameForwardOptions,
  PreviewFrameForwardOptions,
  TextureBridgeOptions,
} from "./types";

export type NativeSender = InstanceType<typeof TextureSender>;
export type PollTimer = ReturnType<typeof setTimeout>;

/** Integer bounds the native preview tap runs with. */
export type PreviewBounds = {
  readonly width: number;
  readonly height: number;
};

/** The native preview tap on the live sender. Polling = Applied with an armed Windows poll timer. */
export type PreviewTap =
  | { readonly kind: "off" }
  | { readonly kind: "applied"; readonly bounds: PreviewBounds }
  | { readonly kind: "polling"; readonly bounds: PreviewBounds; readonly timer: PollTimer };

export type LiveBridge = {
  readonly kind: "live";
  readonly sender: NativeSender;
  readonly tap: PreviewTap;
  readonly options: TextureBridgeOptions;
  readonly previewManager: PreviewManager | null;
  readonly sizeCorrection: SizeCorrectionState;
};

export type BridgePhase = LiveBridge | { readonly kind: "disposed" };

/** Why a sender is being created; echoed back with the outcome. */
export type SenderAttempt =
  | { readonly kind: "resize"; readonly previous: TextureBridgeOptions }
  | { readonly kind: "rollback"; readonly cause: unknown };

/** A `forwardFrames` / `forwardPreviewFrames` call. */
export type ForwardRequest =
  | {
      readonly kind: "frames";
      readonly target: WebContents;
      readonly options?: FrameForwardOptions;
    }
  | {
      readonly kind: "preview";
      readonly target: WebContents;
      readonly options: PreviewFrameForwardOptions;
    };

/**
 * Everything but a paint. A paint is decided by {@link paintRecipient} and
 * {@link reducePaintDone}: they run once per frame, so they take their inputs
 * as arguments instead of an event object and the driver calls them directly.
 */
export type BridgeEvent =
  | { readonly kind: "resize"; readonly width: number; readonly height: number }
  | {
      readonly kind: "sender-created";
      readonly sender: NativeSender;
      readonly attempt: SenderAttempt;
    }
  | { readonly kind: "sender-failed"; readonly error: unknown; readonly attempt: SenderAttempt }
  | { readonly kind: "reconcile-tap"; readonly wanted: PreviewBounds | null }
  | { readonly kind: "tap-installed"; readonly bounds: PreviewBounds }
  | { readonly kind: "tap-failed"; readonly error: Error }
  | { readonly kind: "poll-armed"; readonly timer: PollTimer }
  | { readonly kind: "poll-due" }
  | { readonly kind: "poll-pending" }
  | { readonly kind: "preview-frame"; readonly frame: PreviewFrame }
  | { readonly kind: "open-preview" }
  | { readonly kind: "preview-manager-created"; readonly manager: PreviewManager }
  | { readonly kind: "close-preview" }
  | { readonly kind: "register"; readonly request: ForwardRequest; readonly targetAlive: boolean }
  | { readonly kind: "dispose" };

export type BridgeEffect =
  | { readonly kind: "arm-poll" }
  | { readonly kind: "cancel-poll"; readonly timer: PollTimer }
  | { readonly kind: "poll-sender"; readonly sender: NativeSender }
  | { readonly kind: "tick-fps" }
  | { readonly kind: "correct-window-size"; readonly size: Size }
  | { readonly kind: "set-window-size"; readonly options: TextureBridgeOptions }
  | { readonly kind: "stop-sender"; readonly sender: NativeSender }
  | {
      readonly kind: "create-sender";
      readonly options: TextureBridgeOptions;
      readonly attempt: SenderAttempt;
    }
  | { readonly kind: "request-reconcile" }
  | { readonly kind: "install-tap"; readonly sender: NativeSender; readonly bounds: PreviewBounds }
  | { readonly kind: "remove-tap"; readonly sender: NativeSender }
  | { readonly kind: "report-tap-unavailable"; readonly error: Error }
  | {
      readonly kind: "update-preview-size";
      readonly manager: PreviewManager;
      readonly width: number;
      readonly height: number;
    }
  | { readonly kind: "emit-resize"; readonly width: number; readonly height: number }
  | { readonly kind: "throw"; readonly error: unknown }
  | { readonly kind: "fan-out-preview"; readonly frame: PreviewFrame }
  | { readonly kind: "create-preview-manager"; readonly options: TextureBridgeOptions }
  | { readonly kind: "open-preview-window"; readonly manager: PreviewManager }
  | { readonly kind: "close-preview-window"; readonly manager: PreviewManager }
  | { readonly kind: "dispose-preview-manager"; readonly manager: PreviewManager }
  | {
      readonly kind: "register-frames";
      readonly target: WebContents;
      readonly options?: FrameForwardOptions;
    }
  | {
      readonly kind: "register-preview";
      readonly target: WebContents;
      readonly options: PreviewFrameForwardOptions;
      readonly bounds: PreviewBounds;
    }
  | { readonly kind: "refuse-forward" }
  | { readonly kind: "destroy-window" }
  | { readonly kind: "clear-registrations" }
  | { readonly kind: "emit-disposed" };

export type BridgeStep = {
  readonly next: BridgePhase;
  readonly effects: readonly BridgeEffect[];
};

/** Configuration fixed at construction. */
export type BridgeConfig = {
  /** The native tap needs `pollPreview()` to deliver a readback (D3D11 / Windows). */
  readonly previewPolling: boolean;
  /** The codedSize correction of the window size runs (#111: Windows, unit-scale). */
  readonly sizeCorrectionEnabled: boolean;
};

const NONE: readonly BridgeEffect[] = [];

const stay = (phase: BridgePhase): BridgeStep => ({ next: phase, effects: NONE });

/**
 * Integer preview bounds the native tap accepts, or `null` when either side
 * is not finite or rounds to less than 1.
 */
export const toPreviewBounds = (width: number, height: number): PreviewBounds | null => {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  const rounded = { width: Math.round(width), height: Math.round(height) };
  return rounded.width >= 1 && rounded.height >= 1 ? rounded : null;
};

/** The bounds the tap currently runs with, `null` when it is off. */
const tapBounds = (tap: PreviewTap): PreviewBounds | null => {
  switch (tap.kind) {
    case "off":
      return null;
    case "applied":
    case "polling":
      return tap.bounds;
    // mutator-disable: exhaustive never default; bridge phases, taps, attempts, forward requests, events and effects are built only inside bridge.ts and bridge-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = tap;
      throw new Error(`unhandled preview tap: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/** The timer to cancel when the tap leaves Polling. */
const cancelTimer = (tap: PreviewTap): readonly BridgeEffect[] => {
  switch (tap.kind) {
    case "off":
    case "applied":
      return NONE;
    case "polling":
      return [{ kind: "cancel-poll", timer: tap.timer }];
    // mutator-disable: exhaustive never default; bridge phases, taps, attempts, forward requests, events and effects are built only inside bridge.ts and bridge-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = tap;
      throw new Error(`unhandled preview tap: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const sameBounds = (a: PreviewBounds | null, b: PreviewBounds | null): boolean =>
  a?.width === b?.width && a?.height === b?.height;

/** A new correction budget toward the size `resize()` or its rollback just set. */
const restartCorrection = (options: TextureBridgeOptions): SizeCorrectionState =>
  startSizeCorrection({ width: options.width, height: options.height }, SETTLE_FRAMES);

// Per-frame effects are shared constants: a paint must not allocate more than it needs.
const TICK_FPS: BridgeEffect = { kind: "tick-fps" };
const ARM_POLL: BridgeEffect = { kind: "arm-poll" };
const TICK_ONLY: readonly BridgeEffect[] = [TICK_FPS];
const ARM_THEN_TICK: readonly BridgeEffect[] = [ARM_POLL, TICK_FPS];
const ARM_ONLY: readonly BridgeEffect[] = [ARM_POLL];

/**
 * Whether to arm the Windows poll after a send or a pending poll: only where
 * polling is needed and only from Applied (Polling already has its timer).
 */
const shouldArmPoll = (live: LiveBridge, config: BridgeConfig): boolean => {
  if (!config.previewPolling) return false;
  switch (live.tap.kind) {
    case "applied":
      return true;
    case "off":
    case "polling":
      return false;
    // mutator-disable: exhaustive never default; bridge phases, taps, attempts, forward requests, events and effects are built only inside bridge.ts and bridge-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = live.tap;
      throw new Error(`unhandled preview tap: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/** After a paint: arm the poll (only after a send), tick fps, then the codedSize correction step (#111). */
const finishPaint = (
  live: LiveBridge,
  coded: Size | undefined,
  sent: boolean,
  config: BridgeConfig,
): BridgeStep => {
  const base = sent && shouldArmPoll(live, config) ? ARM_THEN_TICK : TICK_ONLY;
  if (!config.sizeCorrectionEnabled || coded === undefined) {
    return { next: live, effects: base };
  }
  const step = stepSizeCorrection(live.sizeCorrection, coded);
  // A settled correction hands its state back unchanged: keep the phase instead of copying it every frame.
  const next: LiveBridge =
    step.state === live.sizeCorrection ? live : { ...live, sizeCorrection: step.state };
  if (step.setSize === null) return { next, effects: base };
  return { next, effects: [...base, { kind: "correct-window-size", size: step.setSize }] };
};

/** Live → Disposed, with the teardown in the order it must run. */
const disposeLive = (live: LiveBridge): BridgeStep => ({
  next: { kind: "disposed" },
  effects: [
    // Synchronous destroy: close() is async and loses the race against before-quit.
    { kind: "destroy-window" },
    { kind: "clear-registrations" },
    ...cancelTimer(live.tap),
    // Detach the tap explicitly before stopping, independent of the native side.
    ...(live.tap.kind === "off"
      ? NONE
      : [{ kind: "remove-tap", sender: live.sender } satisfies BridgeEffect]),
    { kind: "stop-sender", sender: live.sender },
    ...(live.previewManager === null
      ? NONE
      : [{ kind: "dispose-preview-manager", manager: live.previewManager } satisfies BridgeEffect]),
    { kind: "emit-disposed" },
  ],
});

/** A fresh sender: the tap starts Off on it and is reconciled again; then the attempt finishes. */
const senderCreated = (
  live: LiveBridge,
  sender: NativeSender,
  attempt: SenderAttempt,
): BridgeStep => {
  const next: LiveBridge = { ...live, sender, tap: { kind: "off" } };
  const reinstall: readonly BridgeEffect[] = [
    ...cancelTimer(live.tap),
    { kind: "request-reconcile" },
  ];
  switch (attempt.kind) {
    case "resize": {
      const { width, height } = live.options;
      const preview: readonly BridgeEffect[] =
        live.previewManager === null
          ? NONE
          : [{ kind: "update-preview-size", manager: live.previewManager, width, height }];
      return { next, effects: [...reinstall, ...preview, { kind: "emit-resize", width, height }] };
    }
    case "rollback":
      return { next, effects: [...reinstall, { kind: "throw", error: attempt.cause }] };
    // mutator-disable: exhaustive never default; bridge phases, taps, attempts, forward requests, events and effects are built only inside bridge.ts and bridge-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = attempt;
      throw new Error(`unhandled sender attempt: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/**
 * The new sender failed. After a resize: restore the previous size and build a
 * sender for it. After a rollback: the stopped sender cannot be replaced, so
 * the bridge disposes itself (#116) and both errors are thrown together.
 */
const senderFailed = (live: LiveBridge, error: unknown, attempt: SenderAttempt): BridgeStep => {
  switch (attempt.kind) {
    case "resize": {
      const previous = attempt.previous;
      return {
        next: { ...live, options: previous, sizeCorrection: restartCorrection(previous) },
        effects: [
          { kind: "set-window-size", options: previous },
          { kind: "create-sender", options: previous, attempt: { kind: "rollback", cause: error } },
        ],
      };
    }
    case "rollback": {
      const disposed = disposeLive(live);
      const aggregate = new AggregateError(
        [attempt.cause, error],
        "resize failed and the previous sender could not be restored; the bridge was disposed",
        { cause: attempt.cause },
      );
      return {
        next: disposed.next,
        effects: [...disposed.effects, { kind: "throw", error: aggregate }],
      };
    }
    // mutator-disable: exhaustive never default; bridge phases, taps, attempts, forward requests, events and effects are built only inside bridge.ts and bridge-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = attempt;
      throw new Error(`unhandled sender attempt: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/** Off when no registration wants the tap, otherwise install the wanted bounds (unless already applied). */
const reconcileTap = (live: LiveBridge, wanted: PreviewBounds | null): BridgeStep => {
  if (sameBounds(wanted, tapBounds(live.tap))) return stay(live);
  if (wanted === null) {
    return {
      next: { ...live, tap: { kind: "off" } },
      effects: [...cancelTimer(live.tap), { kind: "remove-tap", sender: live.sender }],
    };
  }
  return { next: live, effects: [{ kind: "install-tap", sender: live.sender, bounds: wanted }] };
};

const tapInstalled = (tap: PreviewTap, bounds: PreviewBounds): PreviewTap => {
  switch (tap.kind) {
    case "off":
    case "applied":
      return { kind: "applied", bounds };
    case "polling":
      return { kind: "polling", bounds, timer: tap.timer };
    // mutator-disable: exhaustive never default; bridge phases, taps, attempts, forward requests, events and effects are built only inside bridge.ts and bridge-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = tap;
      throw new Error(`unhandled preview tap: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const pollArmed = (live: LiveBridge, timer: PollTimer): BridgeStep => {
  switch (live.tap.kind) {
    case "applied":
      return {
        next: { ...live, tap: { kind: "polling", bounds: live.tap.bounds, timer } },
        effects: NONE,
      };
    case "off":
    case "polling":
      // Nothing to poll for (or a timer is already armed): drop the new one.
      return { next: live, effects: [{ kind: "cancel-poll", timer }] };
    // mutator-disable: exhaustive never default; bridge phases, taps, attempts, forward requests, events and effects are built only inside bridge.ts and bridge-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = live.tap;
      throw new Error(`unhandled preview tap: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const pollDue = (live: LiveBridge): BridgeStep => {
  switch (live.tap.kind) {
    case "polling":
      return {
        next: { ...live, tap: { kind: "applied", bounds: live.tap.bounds } },
        effects: [{ kind: "poll-sender", sender: live.sender }],
      };
    case "off":
    case "applied":
      // The timer was cancelled with the tap; a late fire has nothing to poll.
      return stay(live);
    // mutator-disable: exhaustive never default; bridge phases, taps, attempts, forward requests, events and effects are built only inside bridge.ts and bridge-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = live.tap;
      throw new Error(`unhandled preview tap: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const register = (live: LiveBridge, request: ForwardRequest, targetAlive: boolean): BridgeStep => {
  // A dead target would never fire "destroyed" again, so its entry would never self-prune.
  if (!targetAlive) return { next: live, effects: [{ kind: "refuse-forward" }] };
  switch (request.kind) {
    case "frames":
      return {
        next: live,
        effects: [{ kind: "register-frames", target: request.target, options: request.options }],
      };
    case "preview": {
      const bounds = toPreviewBounds(request.options.width, request.options.height);
      if (bounds === null) return { next: live, effects: [{ kind: "refuse-forward" }] };
      return {
        next: live,
        effects: [
          { kind: "register-preview", target: request.target, options: request.options, bounds },
          { kind: "request-reconcile" },
        ],
      };
    }
    // mutator-disable: exhaustive never default; bridge phases, taps, attempts, forward requests, events and effects are built only inside bridge.ts and bridge-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = request;
      throw new Error(`unhandled forward request: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const reduceLive = (live: LiveBridge, event: BridgeEvent, config: BridgeConfig): BridgeStep => {
  switch (event.kind) {
    case "poll-pending":
      return { next: live, effects: shouldArmPoll(live, config) ? ARM_ONLY : NONE };
    case "resize": {
      const options: TextureBridgeOptions = {
        ...live.options,
        width: event.width,
        height: event.height,
      };
      return {
        next: { ...live, options, sizeCorrection: restartCorrection(options) },
        effects: [
          { kind: "set-window-size", options },
          // Spout requires unique sender names: stop the old sender first.
          { kind: "stop-sender", sender: live.sender },
          { kind: "create-sender", options, attempt: { kind: "resize", previous: live.options } },
        ],
      };
    }
    case "sender-created":
      return senderCreated(live, event.sender, event.attempt);
    case "sender-failed":
      return senderFailed(live, event.error, event.attempt);
    case "reconcile-tap":
      return reconcileTap(live, event.wanted);
    case "tap-installed":
      return { next: { ...live, tap: tapInstalled(live.tap, event.bounds) }, effects: NONE };
    case "tap-failed":
      return {
        next: { ...live, tap: { kind: "off" } },
        effects: [...cancelTimer(live.tap), { kind: "report-tap-unavailable", error: event.error }],
      };
    case "poll-armed":
      return pollArmed(live, event.timer);
    case "poll-due":
      return pollDue(live);
    case "preview-frame":
      return { next: live, effects: [{ kind: "fan-out-preview", frame: event.frame }] };
    case "open-preview":
      return {
        next: live,
        effects: [
          live.previewManager === null
            ? { kind: "create-preview-manager", options: live.options }
            : { kind: "open-preview-window", manager: live.previewManager },
        ],
      };
    case "preview-manager-created":
      return {
        next: { ...live, previewManager: event.manager },
        effects: [{ kind: "open-preview-window", manager: event.manager }],
      };
    case "close-preview":
      return live.previewManager === null
        ? stay(live)
        : { next: live, effects: [{ kind: "close-preview-window", manager: live.previewManager }] };
    case "register":
      return register(live, event.request, event.targetAlive);
    case "dispose":
      return disposeLive(live);
    // mutator-disable: exhaustive never default; bridge phases, taps, attempts, forward requests, events and effects are built only inside bridge.ts and bridge-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled bridge event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/**
 * Disposed: every request is a no-op, except that a resource handed back
 * after the dispose (a paint texture, a sender, a preview manager, a timer)
 * is released, and a registration is refused (inert handle).
 */
const reduceDisposed = (phase: BridgePhase, event: BridgeEvent): BridgeStep => {
  switch (event.kind) {
    case "sender-created":
      return { next: phase, effects: [{ kind: "stop-sender", sender: event.sender }] };
    case "preview-manager-created":
      return {
        next: phase,
        effects: [{ kind: "dispose-preview-manager", manager: event.manager }],
      };
    case "poll-armed":
      return { next: phase, effects: [{ kind: "cancel-poll", timer: event.timer }] };
    case "register":
      return { next: phase, effects: [{ kind: "refuse-forward" }] };
    case "resize":
    case "sender-failed":
    case "reconcile-tap":
    case "tap-installed":
    case "tap-failed":
    case "poll-due":
    case "poll-pending":
    case "preview-frame":
    case "open-preview":
    case "close-preview":
    case "dispose":
      return stay(phase);
    // mutator-disable: exhaustive never default; bridge phases, taps, attempts, forward requests, events and effects are built only inside bridge.ts and bridge-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled bridge event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/**
 * Who delivers a paint: the Live phase (its sender and preview manager), or
 * nobody after dispose, where the sender is stopped and the driver only
 * releases the texture instead of a stream of teardown errors.
 */
export const paintRecipient = (phase: BridgePhase): LiveBridge | null => {
  switch (phase.kind) {
    case "live":
      return phase;
    case "disposed":
      return null;
    // mutator-disable: exhaustive never default; bridge phases, taps, attempts, forward requests, events and effects are built only inside bridge.ts and bridge-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = phase;
      throw new Error(`unhandled bridge phase: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/**
 * After a paint was delivered. A listener that ran during the paint may have
 * disposed the bridge; then nothing follows (no fps tick, no correction, no
 * poll: #189).
 */
export const reducePaintDone = (
  phase: BridgePhase,
  coded: Size | undefined,
  /** The native send ran without throwing (the Windows poll is armed only then). */
  sent: boolean,
  config: BridgeConfig,
): BridgeStep => {
  switch (phase.kind) {
    case "live":
      return finishPaint(phase, coded, sent, config);
    case "disposed":
      return stay(phase);
    // mutator-disable: exhaustive never default; bridge phases, taps, attempts, forward requests, events and effects are built only inside bridge.ts and bridge-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = phase;
      throw new Error(`unhandled bridge phase: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

export const reduceBridge = (
  phase: BridgePhase,
  event: BridgeEvent,
  config: BridgeConfig,
): BridgeStep => {
  switch (phase.kind) {
    case "live":
      return reduceLive(phase, event, config);
    case "disposed":
      return reduceDisposed(phase, event);
    // mutator-disable: exhaustive never default; bridge phases, taps, attempts, forward requests, events and effects are built only inside bridge.ts and bridge-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = phase;
      throw new Error(`unhandled bridge phase: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/** The phase a bridge starts in. */
export const liveBridge = (
  sender: NativeSender,
  options: TextureBridgeOptions,
  previewManager: PreviewManager | null,
): LiveBridge => ({
  kind: "live",
  sender,
  tap: { kind: "off" },
  options,
  previewManager,
  sizeCorrection: startSizeCorrection({ width: options.width, height: options.height }),
});
