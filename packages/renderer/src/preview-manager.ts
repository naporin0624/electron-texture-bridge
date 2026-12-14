import { BrowserWindow, ipcMain } from "electron";
import path from "path";
import type { TextureInfo } from "@napolab/texture-bridge-core";
import { importTexture, sendImportedTexture } from "@napolab/texture-bridge-core/electron";
import { Result, ResultAsync, okAsync } from "neverthrow";
import { PreviewLoadError, TextureDeliveryError, TextureImportError } from "./errors";
import {
  FIRST_PAGE_TOKEN,
  reducePreview,
  reportedFailure,
  trackedWindow,
} from "./preview-manager-phase";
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

type PreviewReadyListener = (event: Electron.IpcMainEvent, token?: unknown) => void;
type Frame = { readonly textureInfo: TextureInfo };
type Phase = PreviewPhase<BrowserWindow, PreviewReadyListener>;
type Event = PreviewEvent<BrowserWindow, PreviewReadyListener, Frame>;
type Effect = PreviewEffect<BrowserWindow, PreviewReadyListener, Frame>;

/**
 * A failed page load as reported through `onError` (#291): the original
 * message (errors.ts convention), the original failure as `cause`.
 */
const loadFailure = (cause: unknown): PreviewLoadError =>
  new PreviewLoadError(toError(cause).message, { cause });

const startLoad = (win: BrowserWindow, size: PreviewSize, token: number): Promise<void> =>
  win.loadFile(assetPath("preview.html"), {
    query: { w: `${size.width}`, h: `${size.height}`, t: `${token}` },
  });

/** `loadFile` with a synchronous throw folded into a Result. */
const safeStartLoad = Result.fromThrowable(startLoad, loadFailure);

/**
 * `t` carries the page token the page echoes in its "preview-ready" ack
 * (#291). A load that throws or rejects goes to `onFailure` instead of
 * escaping or becoming an unhandled rejection; the reducer decides whether
 * to retry.
 */
const loadPreviewPage = (
  win: BrowserWindow,
  size: PreviewSize,
  token: number,
  onFailure: (error: PreviewLoadError) => void,
): void => {
  void safeStartLoad(win, size, token)
    .asyncAndThen((load) => ResultAsync.fromPromise(Promise.resolve(load), loadFailure))
    .match(
      () => {},
      (error) => onFailure(error),
    );
};

/**
 * A token is an integer; anything else (a missing or malformed one) is
 * `null`. Tokens the manager issues start at 1, so no other integer matches.
 */
const asToken = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : null;

/** The `?t=` token of a URL the preview window navigates to, or `null` (`"2x"` is not 2). */
const tokenOfURL = (url: string): number | null => {
  if (!URL.canParse(url)) return null;
  const raw = new URL(url).searchParams.get("t");
  if (raw === null) return null;
  const token = parseInt(raw, 10);
  return `${token}` === raw ? asToken(token) : null;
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
        this.#loadPage(effect.win, effect.size, effect.token);
        return;
      case "schedule-reload": {
        const { win, token } = effect;
        setTimeout(() => {
          this.#dispatch({ kind: "reload-due", win, token, alive: !win.isDestroyed() });
        }, effect.delayMs);
        return;
      }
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
      // mutator-disable: exhaustive never default; PreviewEffect is built only by the reducer in preview-manager-phase.ts (PreviewManager is not exported from the package entry points), and TS rejects a missing case
      default: {
        const _exhaustive: never = effect;
        throw new Error(`unhandled preview effect: ${JSON.stringify(_exhaustive)}`);
      }
      // mutator-enable
    }
  }

  #loadPage(win: BrowserWindow, size: PreviewSize, token: number): void {
    loadPreviewPage(win, size, token, (error) => {
      this.#dispatch({ kind: "load-failed", win, token, error });
    });
  }

  /**
   * Creates the window, registers its own "preview-ready" listener, loads the
   * page, and hands the window and listener back as a follow-up event. The
   * "closed" handler is bound to this window and listener: it arrives on a
   * later tick, possibly after open() already replaced the window (#114).
   * Main-frame, cross-document navigations, failed main-frame loads and
   * renderer crashes of the window go to the reducer too: readiness belongs
   * to one page (#291).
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
    const listener: PreviewReadyListener = (event, token) => {
      this.#dispatch({
        kind: "preview-ready",
        senderId: event.sender.id,
        token: asToken(token),
        alive: this.isOpen,
      });
    };
    this.#dispatch({ kind: "window-created", win, listener });
    ipcMain.on("preview-ready", listener);
    win.webContents.on("did-start-navigation", (details) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      this.#dispatch({ kind: "navigation-started", win, token: tokenOfURL(details.url) });
    });
    win.webContents.on("render-process-gone", () => {
      this.#dispatch({ kind: "render-process-gone", win });
    });
    win.webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      if (!isMainFrame) return;
      const error = loadFailure(
        new Error(`preview page could not load: ${description} (${code}) ${url}`),
      );
      this.#dispatch({ kind: "load-failed", win, token: tokenOfURL(url), error });
    });
    this.#loadPage(win, size, FIRST_PAGE_TOKEN);
    win.on("closed", () => {
      this.#dispatch({ kind: "window-closed", win, listener });
    });
  }
}
