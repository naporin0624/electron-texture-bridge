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
import {
  SETTLE_FRAMES,
  startSizeCorrection,
  stepSizeCorrection,
  type Size,
  type SizeCorrectionState,
} from "./frame-size-correction";
import {
  notifyForwardObserver,
  toForwardStatus,
  unhookDestroyedListener,
  type ForwardOutcome,
} from "./forward-status";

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

/** Bounds the native preview tap currently runs with (`null` = off). */
interface AppliedPreview {
  readonly width: number;
  readonly height: number;
}

/**
 * Integer preview bounds the native tap accepts, or `null` when either side
 * is not finite or rounds to less than 1.
 */
const toPreviewBounds = (width: number, height: number): AppliedPreview | null => {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  const rounded = { width: Math.round(width), height: Math.round(height) };
  return rounded.width >= 1 && rounded.height >= 1 ? rounded : null;
};

/**
 * Delay of the Windows preview poll (see `schedulePreviewPoll`): about half a
 * 60fps frame, so a stopped sender's last preview lands within ~one frame of
 * its GPU completion.
 */
const PREVIEW_POLL_INTERVAL_MS = 8;

/** Handle for a refused registration — see `forwardFrames`. */
const inertForward = (): FrameForward => ({ dispose: () => {}, active: false });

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

/** Exported for unit tests — not part of the package's public entry point. */
export class TextureBridgeImpl extends EventEmitter implements TextureBridge {
  private _renderWindow: BrowserWindow;
  private sender: InstanceType<typeof TextureSender>;
  private previewManager: PreviewManager | null;
  private fpsCounter = new FpsCounter();
  private _disposed = false;
  private lastDropReason: PaintDefect["reason"] | null = null;
  private options: TextureBridgeOptions;
  private readonly policy: OsrScalePolicy;
  private readonly createSender: TextureBridgeDeps["createSender"];
  private readonly forwardEntries = new Set<ForwardEntry>();
  private readonly previewEntries = new Set<PreviewEntry>();
  private appliedPreview: AppliedPreview | null = null;
  private readonly previewPolling: boolean;
  private previewPollTimer: ReturnType<typeof setTimeout> | null = null;
  private sizeCorrection: SizeCorrectionState;
  private readonly sizeCorrectionEnabled: boolean;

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
    this.previewPolling = previewPolling;
    this._renderWindow = renderWindow;
    this.sender = sender;
    this.previewManager = previewManager;
    this.options = options;
    this.policy = policy;
    this.createSender = createSender;
    this.sizeCorrection = startSizeCorrection({ width: options.width, height: options.height });
    this.sizeCorrectionEnabled =
      options.correctFrameSize !== false && policy === "unit-scale" && platform === "win32";
  }

  get renderWindow(): BrowserWindow {
    return this._renderWindow;
  }

  get previewWindow(): BrowserWindow | null {
    return this.previewManager?.window ?? null;
  }

  get isDisposed(): boolean {
    return this._disposed;
  }

  get droppedReason(): PaintDefect["reason"] | null {
    return this.lastDropReason;
  }

  get previewFailure(): Error | null {
    return this.previewManager?.failure ?? null;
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

  /** Handle a paint event from the offscreen BrowserWindow. */
  handlePaint(event: { texture?: PaintTexture }): void {
    const texture = event.texture;
    // If we've been disposed between the paint event and this callback, the
    // underlying sender has been stopped and calling into it would throw
    // "TextureSender has been stopped" for every in-flight paint. Drop the
    // texture cleanly instead of emitting a stream of teardown errors.
    if (this._disposed) {
      texture?.release?.();
      return;
    }

    if (!texture?.textureInfo) {
      texture?.release?.();
      this.emitFrameDropped({ reason: "no-texture" });
      return;
    }

    // Read before the release below; the correction runs last so a throwing
    // setSize can neither leak the texture nor skip the fps tick.
    const coded = texture.textureInfo.codedSize;

    try {
      // Best-effort monitors: the primitive reports defects, this driver
      // turns them into `forwardStatus` transitions instead of dropping them
      // — a silently dead forward is indistinguishable from a healthy one at
      // every other layer (paint, sender and preview all keep working).
      // Independent of the native Syphon/Spout send — this runs before
      // sendTextureFromPaintEvent so a native send throw cannot suppress a
      // monitor forward. Each call must START synchronously — the paint
      // texture is released in the finally below; the primitive's
      // import/send dispatch runs before its first await.
      for (const entry of this.forwardEntries) {
        // The primitive cannot reject today, but the best-effort contract
        // must not depend on another package's discipline — an unhandled
        // rejection would surface in the main process. A rejection is
        // reported as `send-failed`: it can only escape from the send half,
        // the import half is already wrapped in a Result by the primitive.
        void forwardSharedTexture(texture.textureInfo, entry.target, entry.extraArgs)
          .then((defect) => {
            this.settleForward(entry, defect);
          })
          .catch((err: unknown) => {
            this.settleForward(entry, { reason: "send-failed", cause: toError(err) });
          });
      }

      const defect = sendTextureFromPaintEvent(this.sender, texture.textureInfo);
      if (defect === undefined) {
        this.lastDropReason = null;
      } else {
        this.emitFrameDropped(defect);
      }
      this.schedulePreviewPoll();
      this.previewManager?.sendFrame(texture);
    } catch (err) {
      this.emit("error", toError(err));
    } finally {
      texture.release?.();
    }

    if (this._disposed) return;
    const fps = this.fpsCounter.tick();
    if (fps !== null) {
      this.emit("fps", fps);
    }
    this.correctFrameSize(coded);
  }

  /**
   * On Windows under `"unit-scale"` (DIP == px), unless
   * `correctFrameSize: false`, nudge the window by the difference between the
   * painted and the requested size (#111: Windows at 150% paints 1921x1081
   * for a 1920x1080 window). The rule and its bounds are in
   * `frame-size-correction.ts`; the frame itself is still sent as painted.
   */
  private correctFrameSize(coded: Size | undefined): void {
    if (!this.sizeCorrectionEnabled || coded === undefined) return;
    const step = stepSizeCorrection(this.sizeCorrection, coded);
    this.sizeCorrection = step.state;
    if (step.setSize === null || this._renderWindow.isDestroyed()) return;
    this._renderWindow.setSize(step.setSize.width, step.setSize.height);
  }

  /** Start correcting toward the size `resize()` or its rollback just set. */
  private restartSizeCorrection(): void {
    this.sizeCorrection = startSizeCorrection(
      { width: this.options.width, height: this.options.height },
      SETTLE_FRAMES,
    );
  }

  openPreview(): void {
    if (this._disposed) return;
    if (!this.previewManager) {
      this.previewManager = new PreviewManager(
        this.options.width,
        this.options.height,
        this.options.preview,
        (error) => {
          this.reportPreviewError(error);
        },
      );
    }
    this.previewManager.open();
  }

  /** Best-effort report: a throwing listener is logged, never propagated (#253). */
  private reportPreviewError(error: Error): void {
    notifyForwardObserver(() => this.emit("previewError", error), "previewError listener");
  }

  closePreview(): void {
    this.previewManager?.close();
  }

  forwardFrames(target: WebContents, options?: FrameForwardOptions): FrameForward {
    // Post-dispose registration would retain `target` in forwardEntries
    // forever — dispose() only clears the set once, at teardown time — so a
    // caller that registers after dispose gets an inert handle instead of a
    // silent leak. An already-destroyed target has the same failure mode
    // from the other direction: `once("destroyed", ...)` below would never
    // fire for a target that's already dead, so the entry would never
    // self-prune either — reject it up front instead.
    // `active: false` is the only trace a refused registration leaves —
    // without it the caller wires up a forward, gets a handle, and waits
    // forever for frames that were never going to come.
    if (this._disposed || target.isDestroyed()) return inertForward();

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

  forwardPreviewFrames(target: WebContents, options: PreviewFrameForwardOptions): FrameForward {
    // Same refusal rules as forwardFrames, plus bounds the native tap
    // would reject anyway — judged after rounding, which is what reaches the
    // tap (0.4 would otherwise register and then fail as preview-unavailable).
    if (this._disposed || target.isDestroyed()) return inertForward();
    const bounds = toPreviewBounds(options.width, options.height);
    if (bounds === null) return inertForward();

    const entry: PreviewEntry = {
      target,
      extraArgs: options.extraArgs ?? [],
      onStatus: options.onStatus,
      width: bounds.width,
      height: bounds.height,
      onDestroyed: (): void => {
        this.previewEntries.delete(entry);
        this.applyPreviewTap();
      },
      lastStatus: null,
    };
    const forward = this.registerForward(this.previewEntries, entry, () => {
      this.applyPreviewTap();
    });
    this.applyPreviewTap();
    return forward;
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
   * bridge — the native sender downscales once per frame). A sender that
   * cannot provide the tap (unsupported platform, pipeline failure, an old
   * native binary without `setPreview`) is reported to every registration
   * as `preview-unavailable`, never as `"error"`.
   */
  private applyPreviewTap(): void {
    if (this._disposed) return;
    const [oldest] = this.previewEntries;
    const wanted: AppliedPreview | null = oldest
      ? { width: oldest.width, height: oldest.height }
      : null;
    const applied = this.appliedPreview;
    if (wanted?.width === applied?.width && wanted?.height === applied?.height) return;

    try {
      if (wanted === null) {
        this.appliedPreview = null;
        this.cancelPreviewPoll();
        this.sender.setPreview(0, 0, null);
        return;
      }
      this.sender.setPreview(wanted.width, wanted.height, (frame) => {
        this.handlePreviewFrame(frame);
      });
      this.appliedPreview = wanted;
    } catch (err) {
      this.appliedPreview = null;
      const defect: ForwardOutcome = { reason: "preview-unavailable", cause: toError(err) };
      for (const entry of this.previewEntries) {
        this.settleForward(entry, defect, this.previewEntries);
      }
    }
  }

  /**
   * Windows only: make sure the readback of the frame just sent is delivered
   * even if no further send follows (a paused video, a static page). D3D11
   * has no completion callback — without this, the native side only picks a
   * finished readback up at the start of the *next* send. Arms one short
   * timer at a time, only while the tap is on; the timer re-arms only while
   * `pollPreview()` reports a pending readback, so an idle bridge holds no
   * timer. Never scheduled where `previewPolling` is false (macOS).
   */
  private schedulePreviewPoll(): void {
    if (!this.previewPolling || this.appliedPreview === null) return;
    if (this.previewPollTimer !== null) return;
    const timer = setTimeout(() => {
      this.previewPollTimer = null;
      this.pollPreview();
    }, PREVIEW_POLL_INTERVAL_MS);
    // A pending preview must not keep the process alive.
    timer.unref?.();
    this.previewPollTimer = timer;
  }

  private pollPreview(): void {
    if (this._disposed || this.appliedPreview === null) return;
    if (this.pollSenderPreview()) this.schedulePreviewPoll();
  }

  /**
   * One native poll; finished readbacks are delivered synchronously through
   * handlePreviewFrame. `true` while a readback is still pending.
   */
  private pollSenderPreview(): boolean {
    try {
      return this.sender.pollPreview();
    } catch {
      // An old native binary without pollPreview: nothing to poll for, the
      // next send still delivers.
      return false;
    }
  }

  private cancelPreviewPoll(): void {
    if (this.previewPollTimer === null) return;
    clearTimeout(this.previewPollTimer);
    this.previewPollTimer = null;
  }

  /** Native preview tap callback (JS thread): fan the frame out to every target. */
  handlePreviewFrame(frame: PreviewFrame): void {
    if (this._disposed) return;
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

  resize(width: number, height: number): void {
    if (this._disposed) return;

    const prevOpts = this.options;
    this.options = { ...this.options, width, height };

    // 1. Resize offscreen BrowserWindow. Under `"unit-scale"` DIP == px, so the
    //    requested size passes through; under `"device-scale"` `pixelExact`
    //    pre-divides by the primary display's scaleFactor.
    const dip = resolveWindowDipSize(
      this.options,
      this.policy,
      screen.getPrimaryDisplay().scaleFactor,
    );
    this._renderWindow.setSize(dip.width, dip.height);
    this.restartSizeCorrection();

    // 2. Recreate native sender with new dimensions.
    //    Must stop the old sender first — Spout requires unique sender names.
    //    Sender always stays in pixel-space regardless of pixelExact.
    //    If the new sender fails, restore one with the original dimensions.
    this.sender.stop();
    try {
      this.sender = this.createSender(this.options.name, width, height);
    } catch (err) {
      this.rollbackResize(prevOpts, err);
    }
    // The preview tap lives on the native sender, which was just replaced.
    this.reapplyPreviewTap();

    // 3. Update preview canvas size
    this.previewManager?.updateSize(width, height);

    this.emit("resize", width, height);
  }

  /**
   * Restore the pre-resize window size and sender after the new sender
   * failed, then rethrow `cause`. If the rollback sender fails too, the
   * stopped sender cannot be replaced, so the bridge is disposed instead of
   * staying alive on it (#116), and both errors are thrown together.
   */
  private rollbackResize(prevOpts: TextureBridgeOptions, cause: unknown): never {
    this.options = prevOpts;
    const prevDip = resolveWindowDipSize(
      prevOpts,
      this.policy,
      screen.getPrimaryDisplay().scaleFactor,
    );
    this._renderWindow.setSize(prevDip.width, prevDip.height);
    this.restartSizeCorrection();
    try {
      this.sender = this.createSender(prevOpts.name, prevOpts.width, prevOpts.height);
    } catch (rollbackError) {
      this.dispose();
      throw new AggregateError(
        [cause, rollbackError],
        "resize failed and the previous sender could not be restored; the bridge was disposed",
        { cause },
      );
    }
    this.reapplyPreviewTap();
    throw cause;
  }

  /** Re-install the preview tap on a freshly constructed sender. */
  private reapplyPreviewTap(): void {
    this.appliedPreview = null;
    this.applyPreviewTap();
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;

    // Destroy the offscreen window synchronously. `close()` is async and
    // cancellable — it loses the race against `before-quit`, letting Chromium
    // SIGKILL the OSR renderer and pop a crash dialog. Both known consumers
    // independently worked around this by forcing `destroy()`; a hidden
    // offscreen window has no user-facing close semantics to honor.
    if (!this._renderWindow.isDestroyed()) {
      this._renderWindow.destroy();
    }

    // Unhook every entry's "destroyed" listener before clearing — otherwise
    // it stays registered on a caller-owned, possibly long-lived
    // WebContents (e.g. the multiviewer window) forever, retaining this
    // disposed bridge instance and eventually tripping
    // MaxListenersExceededWarning across repeated create/dispose cycles.
    for (const entry of [...this.forwardEntries, ...this.previewEntries]) {
      unhookDestroyedListener(entry);
    }
    this.forwardEntries.clear();
    this.previewEntries.clear();
    // Detach the preview tap explicitly before stopping: stop() would drop
    // it too, but this keeps the teardown order independent of the native
    // side (and of an old native binary without setPreview).
    this.cancelPreviewPoll();
    if (this.appliedPreview !== null) {
      this.appliedPreview = null;
      try {
        this.sender.setPreview(0, 0, null);
      } catch {
        // stop() below releases the tap regardless.
      }
    }
    this.sender.stop();
    this.previewManager?.dispose();
    this.previewManager = null;

    this.emit("disposed");
    this.removeAllListeners();
  }

  [Symbol.dispose](): void {
    this.dispose();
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
