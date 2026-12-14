import type { BrowserWindow, WebContents } from "electron";
import type { PaintDefect } from "@napolab/texture-bridge-core";
import type { ForwardDefect } from "@napolab/texture-bridge-core/electron";

/** Options for the preview window */
export interface PreviewOptions {
  enabled?: boolean;
  width?: number;
  height?: number;
  title?: string;
}

/** Options for createTextureBridge() */
export interface TextureBridgeOptions {
  /** Syphon/Spout sender name visible to VJ software */
  name: string;
  /** Texture width in pixels */
  width: number;
  /** Texture height in pixels */
  height: number;
  /** Target frame rate (default: 60) */
  frameRate?: number;
  /** URL to load in the offscreen renderer (file:// or http://) */
  rendererUrl: string;
  /** Preview window options */
  preview?: PreviewOptions;
  /** Additional webPreferences for the offscreen BrowserWindow */
  webPreferences?: Electron.WebPreferences;
  /**
   * Include the page's alpha channel in the captured texture (default: false).
   *
   * When true, the offscreen BrowserWindow is created with `transparent: true`
   * and a fully-transparent backgroundColor so Chromium's compositor preserves
   * per-pixel alpha into the BGRA shared texture. The page (or its body / root
   * elements) must use a transparent background — opaque CSS will overwrite
   * the alpha and produce a fully-opaque output regardless of this flag.
   *
   * VJ software (Resolume, VDMX, etc.) consumes the alpha channel as the
   * layer's transparency mask, enabling overlay / lower-third compositing.
   */
  includeAlpha?: boolean;
  /**
   * Pin the offscreen framebuffer to exactly `width × height` pixels regardless
   * of the host display's device pixel ratio (default: false).
   *
   * Electron ≥ 41: this option is trivially satisfied and effectively a no-op —
   * the bridge pins `webPreferences.offscreen.deviceScaleFactor` to 1, so the
   * framebuffer always lands at exactly `width × height` pixels regardless of
   * display scaling (Electron 42 changed the OSR default device scale factor
   * to 1.0; the bridge makes it explicit from 41 where the option first
   * exists). The DIP-division described below applies only to Electron 40.
   *
   * Chromium's offscreen render surface is normally sized as `width × height`
   * in DIP (device-independent pixels), so the framebuffer actually delivered
   * to the GPU shared-texture path is `DIP × display.scaleFactor`. On a
   * Windows host running at 150% / 175% display scaling, or on a macOS
   * Retina display, this means a sender declared with `width: 1920` ends up
   * producing a 2880-pixel-wide (or 3360, etc.) texture — and on Windows the
   * window can additionally be clamped to the display work area, producing
   * non-uniform scaling on both axes.
   *
   * When set to `true`:
   * - The BrowserWindow's DIP size is computed as
   *   `Math.round(width / scaleFactor) × Math.round(height / scaleFactor)`
   *   so the resulting framebuffer matches the requested pixel dimensions
   *   on the primary display.
   * - `enableLargerThanScreen: true` is applied so the window is not
   *   clamped to the display work area on macOS (Windows allows it by
   *   default, but the flag is harmless on other platforms).
   * - The Spout / Syphon sender is registered at the requested `width × height`
   *   pixel size — receivers always see the requested dimensions.
   *
   * Limitations:
   * - Computed DIP is rounded to integers. Non-divisible scaleFactor ratios
   *   (e.g., 1920 / 1.75 = 1097.14...) can produce a 1-pixel discrepancy
   *   between the sender's declared size and the actual framebuffer.
   * - Only the primary display's scaleFactor at construction time is honored.
   *   If the system DPI changes mid-session, callers must `resize()` (which
   *   re-applies the math) for the framebuffer to track the new scale.
   */
  pixelExact?: boolean;
  /**
   * Correct the offscreen window size from the size of the frames it paints
   * (#111). Default `true`.
   *
   * On Windows at fractional display scaling, a window asked for 1920×1080
   * can paint 1921×1081 frames. When this is on, the bridge compares each
   * paint's `codedSize` with the requested size and sets the window smaller
   * or larger by the difference: at most 2 px per axis and 3 times per
   * requested size (`resize()` starts over). A larger difference, such as a
   * window clamped to the display, is left alone. Mismatched frames are
   * still sent as painted.
   *
   * Only runs on Windows with Electron ≥ 41 (where the window's DIP size
   * equals its pixel size); elsewhere this option has no effect. Set it to
   * `false` if you size the window yourself.
   */
  correctFrameSize?: boolean;
}

/** Events emitted by TextureBridge */
export interface BridgeEvents {
  fps: [fps: number];
  ready: [];
  error: [error: Error];
  /**
   * A paint frame was dropped before reaching the sender (missing texture /
   * missing platform handle / unsupported platform). Not an error — but if
   * this fires persistently the output is black on the receiving side.
   * Consecutive drops with the same reason are deduped: the event fires on
   * the first occurrence and again only after a successful send or a reason
   * change. A thrown native send failure (surfaced via the "error" event)
   * neither emits frameDropped nor resets the dedupe state — droppedReason
   * keeps the last drop reason until a successful send or a reason change.
   */
  frameDropped: [defect: PaintDefect];
  /**
   * The delivery state of one `forwardFrames` registration changed. Fires on
   * the first successful frame, on the first failure, on a change of failure
   * reason, and once again on recovery — never per frame. Which registration
   * it refers to is identified by `extraArgs` (the tag passed to
   * {@link TextureBridge.forwardFrames}).
   *
   * Forwarding is best-effort and never surfaces as an `"error"` event: this
   * is the only channel that reports it. Without it a monitor window can go
   * black indefinitely while paint, sender and preview all stay healthy.
   */
  forwardStatus: [status: ForwardStatusEvent];
  /**
   * The preview window could not be fed a frame. Preview delivery is
   * best-effort: the main sender keeps sending, and the failure never
   * surfaces as an `"error"` event. The error is a `TextureImportError` (the
   * shared texture could not be imported) or a `TextureDeliveryError` (it
   * could not be sent to the preview page), with the original as `cause`.
   * It is a `PreviewLoadError` when the preview page itself could not load
   * (`loadFile` failed, or `did-fail-load` for its main frame); the load is
   * retried with backoff (250 ms doubling to 5 s), and this fires once per
   * run of consecutive load failures, which ends when the page acks or on
   * `updateSize()`.
   *
   * Fires once per failure streak: on the first failure, and again only
   * when the failure changes (import ↔ send) or recurs after a successful
   * frame — never per frame. A failure reported before the listener was
   * attached (the preview opens before `createTextureBridge()` resolves) is
   * not emitted again while it persists; read
   * {@link TextureBridge.previewFailure} for the current state. A throwing
   * listener is logged and does not stop later reports.
   */
  previewError: [error: Error];
  disposed: [];
  resize: [width: number, height: number];
}

/**
 * 転送先 1 つ分の配信状態。失敗の立ち上がりと復帰を 1 本のチャネルで表す
 * 判別可能ユニオン — 「今どちらなのか」を分岐で必ず読ませるための形。
 */
export type ForwardStatus =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /**
       * `preview-unavailable` は {@link TextureBridge.forwardPreviewFrames}
       * 専用: ネイティブの縮小プレビュー tap を張れなかった(非対応
       * プラットフォーム / GPU パイプライン構築失敗 / 古いネイティブ binary)。
       * 登録自体は生きている(`active: true`)ので、次の登録・resize で再試行される。
       */
      readonly reason: ForwardDefect["reason"] | "preview-unavailable";
      /** `target-destroyed` には原因例外が無いので省略される */
      readonly cause?: Error;
    };

/**
 * `forwardStatus` イベントの payload。どの登録の話かは `extraArgs`
 * (= {@link FrameForwardOptions.extraArgs}) で識別する。
 */
export type ForwardStatusEvent = ForwardStatus & { readonly extraArgs: readonly unknown[] };

/** Options for {@link TextureBridge.forwardFrames} */
export interface FrameForwardOptions {
  /** `bindSharedTextureReceiver(...).consume()` の handler に varargs で届くタグ(例: slot 番号) */
  readonly extraArgs?: readonly unknown[];
  /**
   * この登録の配信状態が変わったときだけ呼ばれる。`forwardStatus` イベントと
   * 同じ遷移を、対象を絞った形で受け取るための口 — 転送先ごとに別々の宛先へ
   * ログを出す呼び出し側は、こちらの方が相関付けが要らない。
   *
   * best-effort な監視チャネルなので、ここで throw しても転送は止まらない
   * (例外は握られ、`console.error` に落ちる)。
   */
  readonly onStatus?: (status: ForwardStatus) => void;
}

/** Options for {@link TextureBridge.forwardPreviewFrames} */
export interface PreviewFrameForwardOptions {
  /**
   * 縮小プレビューの外接サイズ(px)。フレームはアスペクト比を保ったままこの
   * 枠に収まるよう縮小される(拡大はしない)。macOS ではちょうど収まるサイズ、
   * Windows では枠を覆う最小の 2 のべき乗 mip(1080p を 384x216 で頼むと
   * 480x270)になる — 実寸は毎フレームの `width` / `height` で届く。
   *
   * ネイティブの tap は bridge につき 1 本なので、複数登録がある場合は
   * 最も古い登録のサイズが全登録に使われる。
   */
  readonly width: number;
  readonly height: number;
  /** `consumePreviewFrames(ipcRenderer, { onFrame })` の onFrame に varargs で届くタグ */
  readonly extraArgs?: readonly unknown[];
  /** {@link FrameForwardOptions.onStatus} と同じ — 状態が変わったときだけ呼ばれる */
  readonly onStatus?: (status: ForwardStatus) => void;
}

/** Handle returned by {@link TextureBridge.forwardFrames} */
export interface FrameForward {
  /** 転送登録を解除する。冪等 */
  dispose(): void;
  /**
   * 登録が生きているか。`false` ならこの handle にフレームは流れない —
   * 登録自体が拒否された(bridge が dispose 済み / target が破壊済み)場合と、
   * `dispose()` 済み、target が後から破壊された場合を区別せずに表す。
   *
   * 登録の拒否は 0.14 まで無言だった。呼び出し側は登録直後にこれを見ることで
   * 「配線したつもりで 1 枚も流れない」状態を即座に検出できる。
   */
  readonly active: boolean;
}

/** High-level texture bridge handle */
export interface TextureBridge {
  on<K extends keyof BridgeEvents>(event: K, listener: (...args: BridgeEvents[K]) => void): this;
  off<K extends keyof BridgeEvents>(event: K, listener: (...args: BridgeEvents[K]) => void): this;
  once<K extends keyof BridgeEvents>(event: K, listener: (...args: BridgeEvents[K]) => void): this;

  /**
   * Open the preview window (no-op if already open, and after dispose).
   *
   * @throws whatever `new BrowserWindow` throws — this is one of the two
   * `TextureBridge` methods with a failure path; the rest are no-op-or-emit.
   */
  openPreview(): void;
  /** Close the preview window (no-op if already closed). Never throws. */
  closePreview(): void;

  /**
   * Resize all layers: offscreen window, sender, preview, and worker.
   * No-op after dispose.
   *
   * @throws when the replacement native `TextureSender` cannot be
   * constructed (name collision, device failure). The requested size is
   * rolled back and the previous sender rebuilt before the throw escapes,
   * so the bridge stays usable. If the previous sender cannot be rebuilt
   * either, the bridge is disposed (`"disposed"` fires) and an
   * `AggregateError` is thrown whose `errors` are `[original, rollback]`
   * and whose `cause` is the original error.
   */
  resize(width: number, height: number): void;

  /**
   * Register a `WebContents` (e.g. a monitor/multiviewer window) to receive
   * every subsequent paint frame via zero-copy shared-texture forwarding.
   * Same best-effort contract as the preview path: forward failures
   * (`ForwardDefect`, from `forwardSharedTexture`) never surface as an
   * `"error"` event and never stop the stream — they are reported as state
   * transitions through the `forwardStatus` event and
   * {@link FrameForwardOptions.onStatus} — the receiving end is
   * `bindSharedTextureReceiver(sharedTexture, { registry }).consume()` on
   * `@napolab/texture-bridge-renderer/client`, with `registry` from
   * `createSharedTextureBindingRegistry()`. Call `dispose()` on the
   * returned {@link FrameForward} to stop forwarding to that target
   * (idempotent).
   *
   * The current implementation imports the texture once per target per
   * frame. When multiple targets share the same source frame, there is
   * room to optimize to "import once per frame → send to every target →
   * release only after all sends settle" — deferred as YAGNI until a
   * multi-target workload actually needs it.
   *
   * Calling this after the bridge has been disposed — or against an
   * already-destroyed `target` — returns an inert {@link FrameForward} whose
   * `dispose()` is a no-op and whose `active` is `false`; it does not
   * register. Check `active` at the call site to catch a refused wiring.
   */
  forwardFrames(target: WebContents, options?: FrameForwardOptions): FrameForward;

  /**
   * Register a `WebContents` to receive a small, CPU-side preview of every
   * subsequent frame (e.g. a 384x216 thumbnail in a deck list) — a cheaper
   * alternative to {@link forwardFrames} when the target only needs to show
   * a thumbnail.
   *
   * The downscale runs natively on the GPU in the same submission as the
   * Syphon/Spout send and is read back asynchronously (never a GPU wait on
   * the send path), then delivered with
   * `webContents.send(PREVIEW_FRAME_CHANNEL, { width, height, data }, ...extraArgs)`
   * — `data` is tightly packed upright RGBA. Electron's per-frame
   * shared-texture import / sync-token flush / release round-trip is not
   * involved at all. Receive it with `consumePreviewFrames(ipcRenderer, { onFrame })`
   * from `@napolab/texture-bridge-renderer/client`.
   *
   * Same best-effort contract as {@link forwardFrames}: delivery problems
   * never surface as `"error"` and never affect the Syphon/Spout output;
   * they are reported as `forwardStatus` / `onStatus` transitions —
   * including `preview-unavailable` when the native tap cannot be set up.
   * The native tap only runs while at least one registration exists, and
   * survives {@link resize}. Returns an inert handle (`active: false`) after
   * dispose, for an already-destroyed target, or for bounds that are not
   * finite or round to less than 1.
   *
   * Latency: on macOS each preview is delivered from the GPU completion of
   * its own frame. On Windows (D3D11 has no completion callback) the
   * readback is polled: by the next send, and — while the tap is on and a
   * readback is pending — by a short bridge timer, so the last frame of a
   * deck that stops painting (a paused video, a static page) still arrives
   * within roughly a timer tick after the GPU finishes it.
   */
  forwardPreviewFrames(target: WebContents, options: PreviewFrameForwardOptions): FrameForward;

  /** The offscreen BrowserWindow used for rendering */
  readonly renderWindow: BrowserWindow;
  /** The preview BrowserWindow, if open */
  readonly previewWindow: BrowserWindow | null;

  /** Whether the bridge has been disposed */
  readonly isDisposed: boolean;

  /**
   * Reason of the most recently dropped frame, or `null` after a successful
   * send (or before the first paint). Lets callers observe a drop that
   * latched before their `frameDropped` listener was attached (e.g. while
   * the renderer page was still loading).
   */
  readonly droppedReason: PaintDefect["reason"] | null;

  /**
   * The preview failure last emitted as `previewError` while it persists
   * (the first error of the streak), or `null` after a frame reached the
   * preview again, before any failure, and while no preview window is open
   * (never opened, closed, re-opened, or the bridge disposed). Lets callers
   * observe a failure that latched before their `previewError` listener was
   * attached (e.g. while the renderer page was still loading). While the
   * preview page keeps failing to load it holds that run's
   * `PreviewLoadError`, cleared when the page acks or on `updateSize()`.
   */
  readonly previewFailure: Error | null;

  /**
   * Tear down all resources. The offscreen window is `destroy()`ed
   * synchronously (not `close()`d) so teardown cannot lose the race against
   * `before-quit` — no separate `renderWindow.destroy()` workaround is
   * needed. The preview window (a visible window with real close semantics)
   * still closes normally via `close()`. Terminal operation — the bridge
   * cannot be reused afterward.
   */
  dispose(): void;

  /** Alias for dispose(), enabling `using bridge = await createTextureBridge(...)` */
  [Symbol.dispose](): void;
}
