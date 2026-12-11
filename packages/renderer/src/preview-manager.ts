import { BrowserWindow, ipcMain, sharedTexture } from "electron";
import path from "path";
import type { TextureInfo } from "@napolab/texture-bridge-core";
import { sendImportedTexture } from "@napolab/texture-bridge-core/electron";
import { Result, ResultAsync, okAsync } from "neverthrow";
import { reducePreview, trackedWindow } from "./preview-manager-phase";
import type {
  PreviewEffect,
  PreviewEvent,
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

/**
 * `importSharedTexture` with its throw folded into a Result, bound once at
 * module scope (arguments are forwarded — no IIFE-style immediate call).
 */
const safeImportSharedTexture = Result.fromThrowable(
  (textureInfo: TextureInfo) => sharedTexture.importSharedTexture({ textureInfo }),
  toError,
);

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

/**
 * Preview delivery is best-effort by design: both failure channels are
 * intentionally discarded at this edge (the main bridge already reports real
 * pipeline errors); sendImportedTexture funnels sync throws and rejections
 * alike into the ResultAsync error channel.
 */
const sendPreviewFrame = (win: BrowserWindow, frame: Frame): void => {
  void safeImportSharedTexture(frame.textureInfo)
    .asyncAndThen((imported) => {
      if (!imported) return okAsync(undefined);
      return ResultAsync.fromPromise(
        sendImportedTexture(win.webContents.mainFrame, imported),
        toError,
      );
    })
    .match(
      () => undefined,
      () => undefined,
    );
};

/**
 * Public methods only turn into events; `#dispatch` is the only place that
 * assigns the phase and runs effects (see preview-manager-phase.ts and
 * specs/preview_manager.qnt).
 */
export class PreviewManager {
  readonly #title: string;
  #phase: Phase;

  constructor(width: number, height: number, options?: PreviewOptions) {
    this.#title = options?.title ?? "Preview (GPU Zero-Copy)";
    this.#phase = { kind: "closed", size: { width, height } };
  }

  get window(): BrowserWindow | null {
    return trackedWindow(this.#phase);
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
        sendPreviewFrame(effect.win, effect.frame);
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
