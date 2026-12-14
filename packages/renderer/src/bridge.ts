import { EventEmitter } from "events";
import { app, BrowserWindow, screen, type Event, type WebContents } from "electron";
import {
  TextureSender,
  sendTextureFromPaintEvent,
  type PaintTexture,
  type PaintDefect,
} from "@napolab/texture-bridge-core";
import { forwardSharedTexture } from "@napolab/texture-bridge-core/electron";
import type { PreviewFrame } from "@napolab/texture-bridge-core";
import { PreviewManager } from "./preview-manager";
import { PREVIEW_FRAME_CHANNEL, type PreviewFrameMessage } from "./client/preview-protocol";
import { FpsCounter } from "./fps-counter";
import type {
  TextureBridgeOptions,
  TextureBridge,
  ForwardStatus,
  ForwardStatusEvent,
  FrameForward,
  FrameForwardOptions,
  PreviewFrameForwardOptions,
} from "./types";
import { toError } from "./to-error";
import type { Size } from "./frame-size-correction";
import { Result } from "neverthrow";
import {
  liveBridge,
  paintRecipient,
  reduceBridge,
  reducePaintDone,
  type BridgeConfig,
  type BridgeEffect,
  type BridgeEvent,
  type BridgePhase,
  type BridgeStep,
  type ForwardRequest,
  type NativeSender,
  type PreviewBounds,
  type SenderAttempt,
} from "./bridge-phase";
import {
  notifyForwardObserver,
  toForwardStatus,
  unhookDestroyedListener,
  type ForwardOutcome,
} from "./forward-status";

// The reducers bound once at module scope. A paint calls two of them, 60 times
// a second; read through the import, each call pays the module namespace's
// getter under vitest's module runner, which the A/B paint bench measures
// (#342).
const paintRecipientOf = paintRecipient;
const reducePaintDoneOf = reducePaintDone;
const reduceBridgeOf = reduceBridge;

/**
 * Convert a pixel-space size to a device-independent (DIP) size for a given
 * display scaleFactor. Used when `pixelExact: true` is set so the offscreen
 * BrowserWindow's DIP size produces the requested framebuffer pixel count.
 *
 * Math.round (rather than floor / ceil) minimizes the rounding error when the
 * scaleFactor does not divide the pixel size evenly (e.g., 1920 / 1.75 =
 * 1097.14 → 1097 → 1097 × 1.75 = 1919.75, which Chromium typically rounds
 * back to 1920).
 */
export const computeDipSize = (
  pixelWidth: number,
  pixelHeight: number,
  scaleFactor: number,
): { width: number; height: number } => {
  if (scaleFactor <= 0) {
    return { width: Math.max(1, pixelWidth), height: Math.max(1, pixelHeight) };
  }
  return {
    width: Math.max(1, Math.round(pixelWidth / scaleFactor)),
    height: Math.max(1, Math.round(pixelHeight / scaleFactor)),
  };
};

/**
 * How the OSR compositor maps the window's DIP size to the shared-texture
 * pixel size.
 *
 * - `"device-scale"` (Electron ≤ 40): the paint framebuffer is
 *   `DIP × display.scaleFactor`, and `webPreferences.offscreen.deviceScaleFactor`
 *   is ignored — `pixelExact` must pre-divide the window size to hit an exact
 *   pixel count.
 * - `"unit-scale"` (Electron ≥ 41): `offscreen.deviceScaleFactor` is honored
 *   (and defaults to 1.0 from Electron 42), so we pin it to 1 and DIP == px
 *   holds deterministically — no DIP division, `pixelExact` is trivially
 *   satisfied.
 *
 * Empirical basis: reports/2026-08-11-pixelexact-osr-scale-investigation.md
 * (measured on Electron 40.2.1 / 41.10.4 / 42.4.0, macOS Retina scaleFactor 2).
 */
export type OsrScalePolicy = "device-scale" | "unit-scale";

/** Parse the Electron major version; 0 when missing or malformed. */
export const resolveElectronMajor = (versions: { electron?: string }): number => {
  const [major] = (versions.electron ?? "").split(".");
  const parsed = parseInt(major ?? "", 10);
  return Number.isNaN(parsed) ? 0 : parsed;
};

/** `offscreen.deviceScaleFactor` exists (and is honored) from Electron 41. */
export const resolveOsrScalePolicy = (electronMajor: number): OsrScalePolicy =>
  electronMajor >= 41 ? "unit-scale" : "device-scale";

/**
 * Window DIP size for the requested pixel size under the given policy.
 * Under unit-scale DIP == px, so the size passes through; under device-scale
 * only `pixelExact` pre-divides by the display scaleFactor (legacy behavior).
 */
export const resolveWindowDipSize = (
  options: Pick<TextureBridgeOptions, "width" | "height" | "pixelExact">,
  policy: OsrScalePolicy,
  scaleFactor: number,
): { width: number; height: number } => {
  if (policy === "unit-scale") return { width: options.width, height: options.height };
  if (options.pixelExact === true)
    return computeDipSize(options.width, options.height, scaleFactor);
  return { width: options.width, height: options.height };
};

interface PaintEvent extends Event {
  texture?: PaintTexture;
}

/**
 * One `forwardFrames` registration. `lastStatus` is the only mutable field —
 * it is the dedupe cursor that turns a per-frame result stream into the
 * state-change stream `forwardStatus` / `onStatus` promise to deliver.
 */
interface ForwardEntry {
  readonly target: WebContents;
  readonly extraArgs: readonly unknown[];
  readonly onStatus?: (status: ForwardStatus) => void;
  readonly onDestroyed: () => void;
  /** Last reported state, or `null` before the first frame settles. */
  lastStatus: "ok" | ForwardOutcome["reason"] | null;
}

/** One `forwardPreviewFrames` registration: a forward plus its bounds. */
interface PreviewEntry extends ForwardEntry {
  readonly width: number;
  readonly height: number;
}

/**
 * Delay of the Windows preview poll (see the `arm-poll` effect): about half a
 * 60fps frame, so a stopped sender's last preview lands within ~one frame of
 * its GPU completion.
 */
const PREVIEW_POLL_INTERVAL_MS = 8;

/** Handle for a refused registration — see `forwardFrames`. */
const inertForward = (): FrameForward => ({ dispose: () => {}, active: false });

/**
 * One forward's outcome, as a value: `undefined` when it reached the target,
 * otherwise the defect. The primitive cannot reject today, but the
 * best-effort contract must not depend on another package's discipline — a
 * rejection becomes a `send-failed` outcome (it can only escape from the send
 * half; the import half is already wrapped in a Result by the primitive).
 *
 * A plain promise rather than a ResultAsync: this runs for every forward on
 * every paint, and the ResultAsync wrapper measured +42% on the 4-forward
 * paint bench. The rejection is folded here, so the driver has one outcome
 * to settle and no error channel to match.
 */
const forwardOutcome = (
  info: NonNullable<PaintTexture["textureInfo"]>,
  target: WebContents,
  extraArgs: readonly unknown[],
): Promise<ForwardOutcome | undefined> =>
  forwardSharedTexture(info, target, extraArgs).catch(
    (err: unknown): ForwardOutcome => ({ reason: "send-failed", cause: toError(err) }),
  );

const installTap = (
  sender: NativeSender,
  bounds: PreviewBounds,
  onFrame: (frame: PreviewFrame) => void,
): void => {
  sender.setPreview(bounds.width, bounds.height, onFrame);
};
/** setPreview can throw on a live sender (unsupported platform, pipeline failure, an old binary without it). */
const safeInstallTap = Result.fromThrowable(installTap, toError);

const removeTap = (sender: NativeSender): void => {
  sender.setPreview(0, 0, null);
};
/** Removing only throws on a stopped sender (or an old binary); stop() releases the tap regardless. */
const safeRemoveTap = Result.fromThrowable(removeTap, toError);

const createSenderFor = (
  create: TextureBridgeDeps["createSender"],
  options: TextureBridgeOptions,
): NativeSender => create(options.name, options.width, options.height);
/** The constructor throws on a Spout name collision or a device failure; the reducer decides what that means. */
const safeCreateSender = Result.fromThrowable(createSenderFor, (error: unknown) => error);

const pollSender = (sender: NativeSender): boolean => sender.pollPreview();
/** An old native binary without pollPreview: nothing to poll for, the next send still delivers. */
const safePollSender = Result.fromThrowable(pollSender, toError);

/**
 * Injectable constructors for {@link createTextureBridgeWith}. Lets tests and
 * embedders substitute the two heavyweight resources — the offscreen
 * BrowserWindow and the native TextureSender — with doubles (the pattern
 * consumers previously built themselves as `createDeckWith(createBridge)`).
 * Note: the factory still consults Electron's `app` / `screen` globals and
 * constructs the preview window directly, so a fully Electron-free test
 * environment additionally needs those mocked.
 * Future dependencies will be added as optional fields, so object literals
 * passing only these two members keep compiling.
 *
 * `createSender` returns the full native `TextureSender` type, so a test
 * double typed as `InstanceType<typeof TextureSender>` must also provide
 * `setPreview` and `pollPreview` (no-ops are enough when previews are unused).
 */
export interface TextureBridgeDeps {
  createWindow: (options: Electron.BrowserWindowConstructorOptions) => BrowserWindow;
  createSender: (name: string, width: number, height: number) => InstanceType<typeof TextureSender>;
}

/**
 * Exported for unit tests — not part of the package's public entry point.
 *
 * The lifecycle (Live | Disposed, the preview tap, sender re-creation) is the
 * reducer in `bridge-phase.ts`; this class is its driver. Public methods only
 * build an event and dispatch it; `dispatch` is the only place that assigns
 * the phase.
 */
export class TextureBridgeImpl extends EventEmitter implements TextureBridge {
  private readonly _renderWindow: BrowserWindow;
  private phase: BridgePhase;
  private readonly config: BridgeConfig;
  private fpsCounter = new FpsCounter();
  private lastDropReason: PaintDefect["reason"] | null = null;
  private readonly policy: OsrScalePolicy;
  private readonly createSender: TextureBridgeDeps["createSender"];
  private readonly forwardEntries = new Set<ForwardEntry>();
  private readonly previewEntries = new Set<PreviewEntry>();

  /**
   * @param previewPolling Whether the native preview tap needs
   *   `sender.pollPreview()` to deliver a readback without a following send.
   *   Only D3D11 (Windows) does; on macOS the poll is never scheduled.
   * @param platform Where the bridge runs; the frame size correction (#111)
   *   only runs on `"win32"`.
   */
  constructor(
    renderWindow: BrowserWindow,
    sender: InstanceType<typeof TextureSender>,
    previewManager: PreviewManager | null,
    options: TextureBridgeOptions,
    policy: OsrScalePolicy = resolveOsrScalePolicy(resolveElectronMajor(process.versions)),
    createSender: TextureBridgeDeps["createSender"] = (name, width, height) =>
      new TextureSender(name, width, height),
    previewPolling: boolean = process.platform === "win32",
    platform: NodeJS.Platform = process.platform,
  ) {
    super();
    this._renderWindow = renderWindow;
    this.policy = policy;
    this.createSender = createSender;
    this.phase = liveBridge(sender, options, previewManager);
    this.config = {
      previewPolling,
      sizeCorrectionEnabled:
        options.correctFrameSize !== false && policy === "unit-scale" && platform === "win32",
    };
  }

  get renderWindow(): BrowserWindow {
    return this._renderWindow;
  }

  get previewWindow(): BrowserWindow | null {
    return this.livePreviewManager()?.window ?? null;
  }

  get isDisposed(): boolean {
    return this.phase.kind === "disposed";
  }

  get droppedReason(): PaintDefect["reason"] | null {
    return this.lastDropReason;
  }

  get previewFailure(): Error | null {
    return this.livePreviewManager()?.failure ?? null;
  }

  /** The preview manager of a live bridge; a disposed bridge has none. */
  private livePreviewManager(): PreviewManager | null {
    switch (this.phase.kind) {
      case "live":
        return this.phase.previewManager;
      case "disposed":
        return null;
      // mutator-disable: exhaustive never default; bridge phases, taps, attempts, forward requests, events and effects are built only inside bridge.ts and bridge-phase.ts (not exported from the package entry points), and TS rejects a missing case
      default: {
        const _exhaustive: never = this.phase;
        throw new Error(`unhandled bridge phase: ${JSON.stringify(_exhaustive)}`);
      }
      // mutator-enable
    }
  }

  /** Emit `frameDropped`, deduping consecutive drops with the same reason. */
  private emitFrameDropped(defect: PaintDefect): void {
    if (defect.reason === this.lastDropReason) return;
    this.lastDropReason = defect.reason;
    this.emit("frameDropped", defect);
  }

  /**
   * Record one frame's forward outcome for `entry` and announce it only when
   * it differs from the last announced one — the first success, the first
   * failure, a change of failure reason, and the recovery back to success.
   * At 30fps a stuck target would otherwise emit 30 identical events a
   * second (same dedupe stance as `frameDropped`).
   */
  private settleForward(
    entry: ForwardEntry,
    defect: ForwardOutcome | undefined,
    entries: ReadonlySet<ForwardEntry> = this.forwardEntries,
  ): void {
    // A result that lands after the registration was disposed (or pruned by
    // the target's "destroyed" event) describes a forward nobody owns
    // anymore — reporting it would resurrect a dead handle in the log.
    if (!entries.has(entry)) return;
    const next = defect?.reason ?? "ok";
    if (next === entry.lastStatus) return;
    entry.lastStatus = next;

    const status = toForwardStatus(defect);
    notifyForwardObserver(() => entry.onStatus?.(status), "forwardFrames onStatus");
    const event: ForwardStatusEvent = { ...status, extraArgs: entry.extraArgs };
    notifyForwardObserver(() => this.emit("forwardStatus", event), "forwardStatus listener");
  }

  /**
   * Handle a paint event from the offscreen BrowserWindow. The reducer picks
   * the recipient; after dispose there is none and the texture is only
   * released (the sender is stopped).
   */
  handlePaint(event: { texture?: PaintTexture }): void {
    const live = paintRecipientOf(this.phase);
    if (live === null) {
      event.texture?.release?.();
      return;
    }
    this.deliverPaint(event.texture, live.sender, live.previewManager);
  }

  /** Forwards, the native send, the preview, then the paint's follow-ups. */
  private deliverPaint(
    texture: PaintTexture | undefined,
    sender: NativeSender,
    previewManager: PreviewManager | null,
  ): void {
    if (!texture?.textureInfo) {
      texture?.release?.();
      this.emitFrameDropped({ reason: "no-texture" });
      return;
    }

    // Read before the release below; the correction runs last so a throwing
    // setSize can neither leak the texture nor skip the fps tick.
    const coded = texture.textureInfo.codedSize;
    const sent = this.sendPaintThenRelease(texture, texture.textureInfo, sender, previewManager);

    // A listener above may have disposed the bridge; the reducer drops the follow-up then.
    for (const effect of this.commit(reducePaintDoneOf(this.phase, coded, sent, this.config))) {
      this.runEffect(effect);
    }
  }

  /** `sendPaint`, then release the paint texture whatever happened (an "error" listener may throw). */
  private sendPaintThenRelease(
    texture: PaintTexture,
    info: NonNullable<PaintTexture["textureInfo"]>,
    sender: NativeSender,
    previewManager: PreviewManager | null,
  ): boolean {
    try {
      return this.sendPaint(texture, info, sender, previewManager);
    } finally {
      texture.release?.();
    }
  }

  /**
   * Forwards, the native send and the preview window for one paint. `true`
   * once the native send ran without throwing; a throw is reported on "error".
   */
  private sendPaint(
    texture: PaintTexture,
    info: NonNullable<PaintTexture["textureInfo"]>,
    sender: NativeSender,
    previewManager: PreviewManager | null,
  ): boolean {
    try {
      // Best-effort monitors: the primitive reports defects, this driver
      // turns them into `forwardStatus` transitions instead of dropping them
      // — a silently dead forward is indistinguishable from a healthy one at
      // every other layer (paint, sender and preview all keep working).
      // Independent of the native Syphon/Spout send — this runs before
      // sendTextureFromPaintEvent so a native send throw cannot suppress a
      // monitor forward. Each call must START synchronously — the paint
      // texture is released right after this returns; the primitive's
      // import/send dispatch runs before its first await.
      for (const entry of this.forwardEntries) {
        void forwardOutcome(info, entry.target, entry.extraArgs).then((outcome) => {
          this.settleForward(entry, outcome);
        });
      }

      const defect = sendTextureFromPaintEvent(sender, info);
      if (defect === undefined) {
        this.lastDropReason = null;
      } else {
        this.emitFrameDropped(defect);
      }
    } catch (err) {
      this.emit("error", toError(err));
      return false;
    }
    try {
      previewManager?.sendFrame(texture);
    } catch (err) {
      this.emit("error", toError(err));
    }
    return true;
  }

  /** The `correct-window-size` effect (#111); the frame itself is still sent as painted. */
  private correctWindowSize(size: Size): void {
    if (this._renderWindow.isDestroyed()) return;
    this._renderWindow.setSize(size.width, size.height);
  }

  openPreview(): void {
    this.dispatch({ kind: "open-preview" });
  }

  /** Best-effort report: a throwing listener is logged, never propagated (#253). */
  private reportPreviewError(error: Error): void {
    notifyForwardObserver(() => this.emit("previewError", error), "previewError listener");
  }

  closePreview(): void {
    this.dispatch({ kind: "close-preview" });
  }

  forwardFrames(target: WebContents, options?: FrameForwardOptions): FrameForward {
    // Post-dispose registration would retain `target` in forwardEntries
    // forever — dispose() only clears the set once, at teardown time — so a
    // caller that registers after dispose gets an inert handle instead of a
    // silent leak. An already-destroyed target has the same failure mode
    // from the other direction: `once("destroyed", ...)` would never fire
    // for a target that's already dead. `active: false` is the only trace a
    // refused registration leaves (the reducer's `refuse-forward`).
    return this.registration({ kind: "frames", target, options });
  }

  forwardPreviewFrames(target: WebContents, options: PreviewFrameForwardOptions): FrameForward {
    // Same refusal rules as forwardFrames, plus bounds the native tap
    // would reject anyway — judged after rounding, which is what reaches the
    // tap (0.4 would otherwise register and then fail as preview-unavailable).
    return this.registration({ kind: "preview", target, options });
  }

  /** The handle a `register` event resolves to; the reducer registers or refuses exactly once. */
  private registration(request: ForwardRequest): FrameForward {
    const forward = this.dispatchRegistration({
      kind: "register",
      request,
      targetAlive: !request.target.isDestroyed(),
    });
    if (forward === undefined) {
      throw new Error("texture bridge: a registration resolved no handle");
    }
    return forward;
  }

  private registerFrames(
    target: WebContents,
    options: FrameForwardOptions | undefined,
  ): FrameForward {
    // `entry` closes over itself via `onDestroyed` — safe despite the
    // apparent forward reference: the closure only runs once `target`
    // fires "destroyed", by which point `entry` has long been assigned.
    const entry: ForwardEntry = {
      target,
      extraArgs: options?.extraArgs ?? [],
      onStatus: options?.onStatus,
      onDestroyed: (): void => {
        this.forwardEntries.delete(entry);
      },
      lastStatus: null,
    };
    return this.registerForward(this.forwardEntries, entry, () => {});
  }

  private registerPreview(
    target: WebContents,
    options: PreviewFrameForwardOptions,
    bounds: PreviewBounds,
  ): FrameForward {
    const entry: PreviewEntry = {
      target,
      extraArgs: options.extraArgs ?? [],
      onStatus: options.onStatus,
      width: bounds.width,
      height: bounds.height,
      onDestroyed: (): void => {
        this.previewEntries.delete(entry);
        this.reconcileTap();
      },
      lastStatus: null,
    };
    return this.registerForward(this.previewEntries, entry, () => {
      this.reconcileTap();
    });
  }

  /**
   * Shared registration body of `forwardFrames` / `forwardPreviewFrames`:
   * add `entry` to its set, auto-prune it when the target is destroyed, and
   * hand back a handle whose `active` is the set membership. `onRemoved`
   * runs after an explicit `dispose()` removed the entry.
   */
  private registerForward<E extends ForwardEntry>(
    entries: Set<E>,
    entry: E,
    onRemoved: () => void,
  ): FrameForward {
    entries.add(entry);

    // Auto-prune when the target WebContents is destroyed out from under us
    // (e.g. its window closes without the caller ever calling dispose()) —
    // otherwise the entry (and its WebContents reference) sits in the set
    // forever, and every subsequent frame is forwarded against an
    // already-destroyed target.
    entry.target.once("destroyed", entry.onDestroyed);

    // Membership in the set IS the liveness of this registration — reading
    // it through a getter keeps `active` honest for the two teardowns the
    // caller never initiates: the target being destroyed, and the bridge
    // being disposed. Captured as a local because an object-literal getter
    // does not inherit the enclosing `this`.
    return {
      dispose: () => {
        if (!entries.delete(entry)) return;
        // This matters when the same long-lived `target` (e.g. the
        // multiviewer window) is registered and disposed repeatedly across
        // connect/disconnect cycles — without unhooking here, each cycle
        // leaves a dangling "destroyed" listener on that target.
        unhookDestroyedListener(entry);
        onRemoved();
      },
      get active(): boolean {
        return entries.has(entry);
      },
    };
  }

  /**
   * Reconcile the native preview tap with the registrations: off when there
   * are none, otherwise the oldest registration's bounds (one tap per
   * bridge — the native sender downscales once per frame).
   */
  private reconcileTap(): void {
    const [oldest] = this.previewEntries;
    const wanted: PreviewBounds | null = oldest
      ? { width: oldest.width, height: oldest.height }
      : null;
    this.dispatch({ kind: "reconcile-tap", wanted });
  }

  /**
   * The `install-tap` effect. A sender that cannot provide the tap
   * (unsupported platform, pipeline failure, an old native binary without
   * `setPreview`) is reported to every registration as
   * `preview-unavailable`, never as `"error"`.
   */
  private installPreviewTap(sender: NativeSender, bounds: PreviewBounds): void {
    safeInstallTap(sender, bounds, (frame) => {
      this.handlePreviewFrame(frame);
    }).match(
      () => {
        this.dispatch({ kind: "tap-installed", bounds });
      },
      (error) => {
        this.dispatch({ kind: "tap-failed", error });
      },
    );
  }

  private reportTapUnavailable(error: Error): void {
    const defect: ForwardOutcome = { reason: "preview-unavailable", cause: error };
    for (const entry of this.previewEntries) {
      this.settleForward(entry, defect, this.previewEntries);
    }
  }

  /**
   * The `arm-poll` effect (Windows only): make sure the readback of the frame
   * just sent is delivered even if no further send follows (a paused video,
   * a static page). D3D11 has no completion callback — without this, the
   * native side only picks a finished readback up at the start of the *next*
   * send. The reducer arms one timer at a time, only while the tap is
   * applied, and re-arms only while `pollPreview()` reports a pending
   * readback, so an idle bridge holds no timer.
   */
  private armPreviewPoll(): void {
    const timer = setTimeout(() => {
      this.dispatch({ kind: "poll-due" });
    }, PREVIEW_POLL_INTERVAL_MS);
    // A pending preview must not keep the process alive.
    timer.unref?.();
    this.dispatch({ kind: "poll-armed", timer });
  }

  /** One native poll; finished readbacks are delivered synchronously through handlePreviewFrame. */
  private pollPreview(sender: NativeSender): void {
    // No pollPreview (an old binary): treat it as nothing pending.
    if (safePollSender(sender).unwrapOr(false)) this.dispatch({ kind: "poll-pending" });
  }

  /** Native preview tap callback (JS thread): fan the frame out to every target. */
  handlePreviewFrame(frame: PreviewFrame): void {
    this.dispatch({ kind: "preview-frame", frame });
  }

  private fanOutPreview(frame: PreviewFrame): void {
    const message: PreviewFrameMessage = {
      width: frame.width,
      height: frame.height,
      data: frame.data,
    };
    for (const entry of this.previewEntries) {
      // "destroyed" is emitted asynchronously, so a target can already be
      // dead while its entry is still registered.
      if (entry.target.isDestroyed()) {
        this.settleForward(entry, { reason: "target-destroyed" }, this.previewEntries);
        continue;
      }
      try {
        entry.target.send(PREVIEW_FRAME_CHANNEL, message, ...entry.extraArgs);
        this.settleForward(entry, undefined, this.previewEntries);
      } catch (err) {
        this.settleForward(
          entry,
          { reason: "send-failed", cause: toError(err) },
          this.previewEntries,
        );
      }
    }
  }

  /**
   * Resize the offscreen window and recreate the native sender. If the new
   * sender fails, the previous size and sender are restored and the error is
   * rethrown; if that rollback fails too, the bridge disposes itself (#116)
   * and both errors are thrown together as an `AggregateError`.
   */
  resize(width: number, height: number): void {
    this.dispatch({ kind: "resize", width, height });
  }

  /**
   * The `set-window-size` effect. Under `"unit-scale"` DIP == px, so the
   * requested size passes through; under `"device-scale"` `pixelExact`
   * pre-divides by the primary display's scaleFactor.
   */
  private setWindowSize(options: TextureBridgeOptions): void {
    const dip = resolveWindowDipSize(options, this.policy, screen.getPrimaryDisplay().scaleFactor);
    this._renderWindow.setSize(dip.width, dip.height);
  }

  /** The `create-sender` effect; the outcome comes back as a follow-up event. The sender stays in pixel space. */
  private recreateSender(options: TextureBridgeOptions, attempt: SenderAttempt): void {
    safeCreateSender(this.createSender, options).match(
      (sender) => {
        this.dispatch({ kind: "sender-created", sender, attempt });
      },
      (error) => {
        this.dispatch({ kind: "sender-failed", error, attempt });
      },
    );
  }

  dispose(): void {
    this.dispatch({ kind: "dispose" });
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  /** Unhook every entry's "destroyed" listener, then clear both sets. */
  private clearRegistrations(): void {
    // Unhook before clearing — otherwise it stays registered on a
    // caller-owned, possibly long-lived WebContents (e.g. the multiviewer
    // window) forever, retaining this disposed bridge instance and
    // eventually tripping MaxListenersExceededWarning across repeated
    // create/dispose cycles.
    for (const entry of [...this.forwardEntries, ...this.previewEntries]) {
      unhookDestroyedListener(entry);
    }
    this.forwardEntries.clear();
    this.previewEntries.clear();
  }

  /** Reduce `event`, then run its effects in order. */
  private dispatch(event: BridgeEvent): void {
    for (const effect of this.reduce(event)) this.runEffect(effect);
  }

  /** `dispatch` for a `register` event: the handle its `register-*` / `refuse-forward` effect yields. */
  private dispatchRegistration(event: BridgeEvent): FrameForward | undefined {
    return this.reduce(event)
      .map((effect) => this.runEffect(effect))
      .find((handle) => handle !== undefined);
  }

  /** Reduce `event` and assign the next phase; the effects are for the caller to run, in order. */
  private reduce(event: BridgeEvent): readonly BridgeEffect[] {
    return this.commit(reduceBridgeOf(this.phase, event, this.config));
  }

  /** The only place that assigns the phase: take a reducer's step, return its effects to run in order. */
  private commit(step: BridgeStep): readonly BridgeEffect[] {
    this.phase = step.next;
    return step.effects;
  }

  private runEffect(effect: BridgeEffect): FrameForward | undefined {
    switch (effect.kind) {
      case "arm-poll":
        this.armPreviewPoll();
        return undefined;
      case "cancel-poll":
        clearTimeout(effect.timer);
        return undefined;
      case "poll-sender":
        this.pollPreview(effect.sender);
        return undefined;
      case "tick-fps": {
        const fps = this.fpsCounter.tick();
        if (fps !== null) this.emit("fps", fps);
        return undefined;
      }
      case "correct-window-size":
        this.correctWindowSize(effect.size);
        return undefined;
      case "set-window-size":
        this.setWindowSize(effect.options);
        return undefined;
      case "stop-sender":
        effect.sender.stop();
        return undefined;
      case "create-sender":
        this.recreateSender(effect.options, effect.attempt);
        return undefined;
      case "request-reconcile":
        this.reconcileTap();
        return undefined;
      case "install-tap":
        this.installPreviewTap(effect.sender, effect.bounds);
        return undefined;
      case "remove-tap":
        safeRemoveTap(effect.sender);
        return undefined;
      case "report-tap-unavailable":
        this.reportTapUnavailable(effect.error);
        return undefined;
      case "update-preview-size":
        effect.manager.updateSize(effect.width, effect.height);
        return undefined;
      case "emit-resize":
        this.emit("resize", effect.width, effect.height);
        return undefined;
      case "throw":
        throw effect.error;
      case "fan-out-preview":
        this.fanOutPreview(effect.frame);
        return undefined;
      case "create-preview-manager": {
        const manager = new PreviewManager(
          effect.options.width,
          effect.options.height,
          effect.options.preview,
          (error) => {
            this.reportPreviewError(error);
          },
        );
        this.dispatch({ kind: "preview-manager-created", manager });
        return undefined;
      }
      case "open-preview-window":
        effect.manager.open();
        return undefined;
      case "close-preview-window":
        effect.manager.close();
        return undefined;
      case "dispose-preview-manager":
        effect.manager.dispose();
        return undefined;
      case "register-frames":
        return this.registerFrames(effect.target, effect.options);
      case "register-preview":
        return this.registerPreview(effect.target, effect.options, effect.bounds);
      case "refuse-forward":
        return inertForward();
      case "destroy-window":
        if (!this._renderWindow.isDestroyed()) this._renderWindow.destroy();
        return undefined;
      case "clear-registrations":
        this.clearRegistrations();
        return undefined;
      case "emit-disposed":
        this.emit("disposed");
        this.removeAllListeners();
        return undefined;
      // mutator-disable: exhaustive never default; bridge phases, taps, attempts, forward requests, events and effects are built only inside bridge.ts and bridge-phase.ts (not exported from the package entry points), and TS rejects a missing case
      default: {
        const _exhaustive: never = effect;
        throw new Error(`unhandled bridge effect: ${JSON.stringify(_exhaustive)}`);
      }
      // mutator-enable
    }
  }
}

/**
 * Build the BrowserWindow constructor options for the offscreen renderer.
 *
 * Extracted as a pure function so it can be unit tested without touching
 * Electron's native module — the actual construction happens through
 * `TextureBridgeDeps.createWindow` — `createTextureBridge` binds it to
 * `new BrowserWindow(...)`.
 *
 * `options.includeAlpha` flips the OSR pipeline into alpha-preserving mode:
 * `transparent: true` plus `backgroundColor: "#00000000"` on the BrowserWindow
 * is the documented recipe for Chromium to emit per-pixel alpha into the
 * shared texture. The page itself must use a transparent background
 * (`html, body { background: transparent }`) for the alpha to mean anything.
 *
 * `policy` selects the `offscreen` prefs and `enableLargerThanScreen` gating:
 * under `"unit-scale"` `deviceScaleFactor` is pinned to 1 and
 * `enableLargerThanScreen` is always set (the DIP size equals the requested
 * pixel size, which may exceed the display's work area); under
 * `"device-scale"` behavior is unchanged from before this option existed.
 */
export const buildBrowserWindowOptions = (
  options: TextureBridgeOptions,
  policy: OsrScalePolicy,
): Electron.BrowserWindowConstructorOptions => {
  const { width, height, webPreferences, includeAlpha, pixelExact } = options;

  const offscreen =
    policy === "unit-scale"
      ? { useSharedTexture: true, deviceScaleFactor: 1 }
      : { useSharedTexture: true };
  const largerThanScreen = policy === "unit-scale" || pixelExact === true;

  return {
    width,
    height,
    show: false,
    // `enableLargerThanScreen` is documented as macOS-only but is harmless on
    // other platforms. Under unit-scale the DIP size equals the requested pixel
    // size — which may exceed the display work area — so it is always set;
    // under device-scale it is set only when `pixelExact` requests it.
    ...(largerThanScreen ? { enableLargerThanScreen: true } : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      offscreen,
      ...webPreferences,
    },
    // Hex `#RRGGBBAA` with alpha=0x00 is the explicit "fully transparent
    // backdrop" signal Chromium honors on offscreen render surfaces. The
    // `transparent: true` flag alone leaves the compositor painting opaque,
    // so both keys must be applied together.
    ...(includeAlpha ? { transparent: true, backgroundColor: "#00000000" } : {}),
  };
};

const isURLScheme = (rendererUrl: string): boolean =>
  rendererUrl.startsWith("http://") ||
  rendererUrl.startsWith("https://") ||
  rendererUrl.startsWith("file://");

/** Load `rendererUrl` as a URL when it has a scheme, otherwise as a file path. */
const loadRenderer = async (renderWindow: BrowserWindow, rendererUrl: string): Promise<void> => {
  if (isURLScheme(rendererUrl)) {
    await renderWindow.loadURL(rendererUrl);
    return;
  }
  await renderWindow.loadFile(rendererUrl);
};

/**
 * Create a fully-wired texture bridge: offscreen window, native sender,
 * optional preview, and FPS tracking.
 *
 * Must be called after `app.whenReady()`.
 *
 * Async, so it never throws synchronously — every failure below is a
 * rejection of the returned promise:
 * - called before `app.whenReady()`
 * - the native `TextureSender` cannot be constructed (name collision, device
 *   failure)
 * - `rendererUrl` fails to load (the window, sender and preview created
 *   so far are disposed before the promise rejects)
 *
 * Once the bridge exists, per-frame failures no longer reject or throw: they
 * arrive on `"error"` (`TextureSendError`) and `"frameDropped"`
 * (`PaintDefect`).
 */
export const createTextureBridgeWith =
  (deps: TextureBridgeDeps) =>
  async (options: TextureBridgeOptions): Promise<TextureBridge> => {
    if (!app.isReady()) {
      throw new Error(
        "createTextureBridge()/createTextureBridgeWith() must be called after app.whenReady()",
      );
    }

    const { name, width, height, frameRate = 60, rendererUrl, preview } = options;

    const policy = resolveOsrScalePolicy(resolveElectronMajor(process.versions));

    // ---- Offscreen BrowserWindow ----
    // Window DIP size per the OSR scale policy: under unit-scale DIP == px so the
    // requested size passes through; under device-scale (Electron ≤ 40) pixelExact
    // pre-divides by the primary display's scaleFactor. The sender below always
    // uses pixel-space dimensions.
    const dip = resolveWindowDipSize(options, policy, screen.getPrimaryDisplay().scaleFactor);
    const renderWindow = deps.createWindow(
      buildBrowserWindowOptions({ ...options, ...dip }, policy),
    );
    // Windows clamps a new window to its display, offscreen or not and whatever
    // `enableLargerThanScreen` says: a 1920x1080 window created beside a portrait
    // 1080x1920 display comes out 1080x1080, and so do its frames. Sizing it again
    // after creation is not clamped, so the frames come out the size asked for.
    renderWindow.setSize(dip.width, dip.height);

    // ---- Native sender ----
    const sender = deps.createSender(name, width, height);

    // ---- Bridge instance ----
    const bridge = new TextureBridgeImpl(
      renderWindow,
      sender,
      null,
      options,
      policy,
      deps.createSender,
    );

    // ---- Preview ----
    // Opened through the bridge so the preview manager reports its delivery
    // failures as the bridge's "previewError" event (#253).
    if (preview && preview.enabled !== false) bridge.openPreview();

    // ---- Paint handler (delegates to instance method, no private field access) ----
    renderWindow.webContents.on("paint", (event: PaintEvent) => {
      bridge.handlePaint(event);
    });

    renderWindow.webContents.setFrameRate(frameRate);

    // ---- Load renderer URL ----
    // The caller never receives the bridge when loading fails, so it has
    // nothing to dispose(): tear down the window, sender and preview here
    // before rethrowing, or they outlive the rejected promise.
    try {
      await loadRenderer(renderWindow, rendererUrl);
    } catch (error) {
      bridge.dispose();
      throw error;
    }

    bridge.emit("ready");

    return bridge;
  };

/**
 * {@link createTextureBridgeWith} bound to the real BrowserWindow / TextureSender.
 * Must be called after `app.whenReady()`.
 */
export const createTextureBridge = createTextureBridgeWith({
  createWindow: (options) => new BrowserWindow(options),
  createSender: (name, width, height) => new TextureSender(name, width, height),
});
