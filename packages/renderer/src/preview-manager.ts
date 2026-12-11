import { BrowserWindow, ipcMain } from "electron";
import path from "path";
import type { TextureInfo } from "@napolab/texture-bridge-core";
import { importTexture, sendImportedTexture } from "@napolab/texture-bridge-core/electron";
import { Result, ResultAsync, okAsync } from "neverthrow";
import { TextureDeliveryError, TextureImportError } from "./errors";
import { reducePreview, reportedFailure, trackedWindow } from "./preview-manager-phase";
import type {
  PreviewEffect,
  PreviewEvent,
  PreviewFailureStage,
  PreviewPhase,
  PreviewSize,
} from "./preview-manager-phase";
import { toError } from "./to-error";
import type { PreviewOptions } from "./types";

/**
 * Resolves asset paths relative to dist/assets/. `__dirname` is provided
 * natively in CJS output and injected via tsdown's `--shims` flag in ESM output
 * (see package.json build script), so this works in both module formats.
 */
const assetPath = (filename: string): string => {
  return path.join(__dirname, "assets", filename);
};

/** Wrap a failure with its stage's error class, keeping the original as `cause`. */
const importFailure = (cause: unknown): TextureImportError =>
  new TextureImportError(toError(cause).message, { cause });

const deliveryFailure = (cause: unknown): TextureDeliveryError =>
  new TextureDeliveryError(toError(cause).message, { cause });

/**
 * Core's `importTexture` with its throw folded into a Result, bound once at
 * module scope (arguments are forwarded — no IIFE-style immediate call).
 */
const safeImportSharedTexture = Result.fromThrowable(importTexture, importFailure);

type PreviewReadyListener = (event: Electron.IpcMainEvent) => void;
type Frame = { readonly textureInfo: TextureInfo };
type Phase = PreviewPhase<BrowserWindow, PreviewReadyListener>;
type Event = PreviewEvent<BrowserWindow, PreviewReadyListener, Frame>;
type Effect = PreviewEffect<BrowserWindow, PreviewReadyListener, Frame>;

const loadPreviewPage = (win: BrowserWindow, size: PreviewSize): void => {
  win.loadFile(assetPath("preview.html"), {
    query: { w: `${size.width}`, h: `${size.height}` },
  });
};

type Failure = { readonly stage: PreviewFailureStage; readonly error: Error };

/**
 * Import a frame and send it to the preview window. Produces the outcome; it
 * does not decide what to do with it. sendImportedTexture funnels sync throws
 * and rejections alike into the ResultAsync error channel.
 */
const deliverPreviewFrame = (win: BrowserWindow, frame: Frame): ResultAsync<void, Failure> =>
  safeImportSharedTexture(frame.textureInfo)
    .mapErr((error): Failure => ({ stage: "import", error }))
    .asyncAndThen((imported) => {
      if (!imported) return okAsync(undefined);
      return ResultAsync.fromPromise(
        sendImportedTexture(win.webContents.mainFrame, imported),
        (cause): Failure => ({ stage: "send", error: deliveryFailure(cause) }),
      );
    });

/**
 * Preview delivery is best-effort: a failure never stops the main send path.
 * The outcome goes back to the reducer as a follow-up event, which decides
 * whether the bridge reports it (#253).
 */
const sendPreviewFrame = (
  win: BrowserWindow,
  frame: Frame,
  dispatch: (event: Event) => void,
): void => {
  void deliverPreviewFrame(win, frame).match(
    () => dispatch({ kind: "preview-sent", win }),
    ({ stage, error }) => dispatch({ kind: "preview-failed", win, stage, error }),
  );
};

/**
 * Public methods only turn into events; `#dispatch` is the only place that
 * assigns the phase and runs effects (see preview-manager-phase.ts and
 * specs/preview_manager.qnt).
 */
export class PreviewManager {
  readonly #title: string;
  readonly #onError: (error: Error) => void;
  #phase: Phase;

  /**
   * @param onError Receives preview delivery failures, once per change of
   *   failure (import or send) and again after a successful send in between.
   */
  constructor(
    width: number,
    height: number,
    options: PreviewOptions | undefined,
    onError: (error: Error) => void,
  ) {
    this.#title = options?.title ?? "Preview (GPU Zero-Copy)";
    this.#onError = onError;
    this.#phase = { kind: "closed", size: { width, height } };
  }

  get window(): BrowserWindow | null {
    return trackedWindow(this.#phase);
  }

  /**
   * The failure last reported through `onError` while it persists: `null`
   * after a successful send, and while no window is open (closed, closing,
   * disposed). Read from the phase, so it cannot disagree with the reports.
   */
  get failure(): Error | null {
    return reportedFailure(this.#phase);
  }

  get isOpen(): boolean {
    const win = trackedWindow(this.#phase);
    return win !== null && !win.isDestroyed();
  }

  open(): void {
    this.#dispatch({ kind: "open", alive: this.isOpen });
  }

  sendFrame(texture: Frame): void {
    this.#dispatch({ kind: "send", frame: texture, alive: this.isOpen });
  }

  updateSize(width: number, height: number): void {
    this.#dispatch({ kind: "update-size", size: { width, height }, alive: this.isOpen });
  }

  close(): void {
    this.#dispatch({ kind: "close", alive: this.isOpen });
  }

  dispose(): void {
    this.#dispatch({ kind: "dispose", alive: this.isOpen });
  }

  #dispatch(event: Event): void {
    const { next, effects } = reducePreview(this.#phase, event);
    this.#phase = next;
    for (const effect of effects) {
      this.#run(effect);
    }
  }

  #run(effect: Effect): void {
    switch (effect.kind) {
      case "create-window":
        this.#createWindow(effect.size);
        return;
      case "load-page":
        loadPreviewPage(effect.win, effect.size);
        return;
      case "send-frame":
        sendPreviewFrame(effect.win, effect.frame, (event) => {
          this.#dispatch(event);
        });
        return;
      case "report-error":
        this.#onError(effect.error);
        return;
      case "close-window":
        effect.win.close();
        return;
      case "remove-listener":
        ipcMain.removeListener("preview-ready", effect.listener);
        return;
      default: {
        const _exhaustive: never = effect;
        throw new Error(`unhandled preview effect: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  /**
   * Creates the window, registers its own "preview-ready" listener, loads the
   * page, and hands the window and listener back as a follow-up event. The
   * "closed" handler is bound to this window and listener: it arrives on a
   * later tick, possibly after open() already replaced the window (#114).
   */
  #createWindow(size: PreviewSize): void {
    const win = new BrowserWindow({
      width: Math.round(size.width / 2),
      height: Math.round(size.height / 2),
      title: this.#title,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        preload: assetPath("preview-preload.js"),
      },
    });
    const listener: PreviewReadyListener = (event) => {
      this.#dispatch({ kind: "preview-ready", senderId: event.sender.id, alive: this.isOpen });
    };
    this.#dispatch({ kind: "window-created", win, listener });
    ipcMain.on("preview-ready", listener);
    loadPreviewPage(win, size);
    win.on("closed", () => {
      this.#dispatch({ kind: "window-closed", win, listener });
    });
  }
}
