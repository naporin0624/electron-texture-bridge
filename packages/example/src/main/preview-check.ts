/**
 * Preview check mode (`PREVIEW_CHECK=1`, #355): one source bridge that renders
 * a known test pattern, and one window that shows its `forwardPreviewFrames`
 * thumbnail next to the expected pattern, with buttons to resize the source,
 * change the preview bounds, and close / reopen the window. Built for checking
 * the native preview tap by hand on real hardware (see
 * docs/manual-checks/windows-preview-frames.md).
 */

import { app, BrowserWindow, ipcMain } from "electron";
import path from "path";
import { pathToFileURL } from "node:url";
import { createTextureBridge } from "@napolab/texture-bridge-renderer";
import type { ForwardStatus, FrameForward, TextureBridge } from "@napolab/texture-bridge-renderer";

import { PREVIEW_CHECK_CHANNEL, toSize } from "../shared/preview-check-ipc";
import type { PreviewCheckConfig } from "../shared/preview-check-ipc";
import { appendStatusLog } from "../shared/preview-check";
import type { Size, StatusLogEntry } from "../shared/preview-check";

const INITIAL_SOURCE: Size = { width: 1280, height: 720 };
const INITIAL_BOUNDS: Size = { width: 384, height: 216 };
const LOG_LIMIT = 200;

const rendererUrl = (page: string): string => {
  if (process.env.ELECTRON_RENDERER_URL) return `${process.env.ELECTRON_RENDERER_URL}/${page}`;
  return pathToFileURL(path.join(__dirname, "../renderer", page)).href;
};

const describeStatus = (status: ForwardStatus): string => {
  if (status.ok) return "status: ok";
  if (!status.cause) return `status: ${status.reason}`;
  return `status: ${status.reason}: ${status.cause.message}`;
};

const describeError = (err: unknown): string => (err instanceof Error ? err.message : `${err}`);

const logEntry = (text: string): StatusLogEntry => ({
  at: new Date().toISOString().slice(11, 23),
  text,
});

interface CheckState {
  source: Size;
  bounds: Size;
  window: BrowserWindow | undefined;
  forward: FrameForward | undefined;
  reopening: boolean;
  /** Newest first. Kept here so a page that loads late, or reopens, sees it all. */
  log: readonly StatusLogEntry[];
}

const configOf = (state: CheckState): PreviewCheckConfig => ({
  platform: process.platform,
  source: state.source,
  bounds: state.bounds,
});

const sendToWindow = (state: CheckState, channel: string, payload: unknown): void => {
  const win = state.window;
  if (!win || win.isDestroyed()) return;
  win.webContents.send(channel, payload);
};

const log = (state: CheckState, text: string): void => {
  console.log(`[preview-check] ${text}`);
  const entry = logEntry(text);
  state.log = appendStatusLog(state.log, entry, LOG_LIMIT);
  sendToWindow(state, PREVIEW_CHECK_CHANNEL.status, entry);
};

/** Drops the current registration (if any) and registers one with `state.bounds`. */
const registerPreview = (state: CheckState, bridge: TextureBridge): void => {
  state.forward?.dispose();
  state.forward = undefined;
  const win = state.window;
  if (!win || win.isDestroyed()) return;
  const forward = bridge.forwardPreviewFrames(win.webContents, {
    width: state.bounds.width,
    height: state.bounds.height,
    onStatus: (status) => log(state, describeStatus(status)),
  });
  state.forward = forward;
  log(
    state,
    `registered preview ${state.bounds.width}x${state.bounds.height} (active: ${forward.active})`,
  );
};

const openCheckWindow = (state: CheckState, bridge: TextureBridge): void => {
  const win = new BrowserWindow({
    useContentSize: true,
    width: 1100,
    height: 860,
    title: "Preview Check (forwardPreviewFrames)",
    webPreferences: {
      preload: path.join(__dirname, "../preload/preview-check.js"),
      // The preload imports the package at runtime (externalized by
      // electron-vite), which a sandboxed preload cannot `require`.
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  state.window = win;
  void win.loadURL(rendererUrl("preview-check.html"));
  // Registration is safe before the page loads: frames sent before the
  // preload listens are dropped, and the next frame follows a tick later.
  // Log entries sent that early are dropped too (the first status is never
  // repeated), so the page reads the whole log from `getLog` once it loads.
  registerPreview(state, bridge);

  win.on("closed", () => {
    state.forward?.dispose();
    state.forward = undefined;
    if (state.window === win) state.window = undefined;
    if (state.reopening) {
      state.reopening = false;
      openCheckWindow(state, bridge);
      return;
    }
    // The source bridge's hidden offscreen window would keep the app alive.
    app.quit();
  });
};

const registerHandlers = (state: CheckState, bridge: TextureBridge): void => {
  ipcMain.handle(PREVIEW_CHECK_CHANNEL.getConfig, () => configOf(state));
  ipcMain.handle(PREVIEW_CHECK_CHANNEL.getLog, () => state.log);

  ipcMain.handle(PREVIEW_CHECK_CHANNEL.resizeSource, (_event, value: unknown) => {
    const size = toSize(value);
    if (!size) return "invalid size";
    try {
      bridge.resize(size.width, size.height);
    } catch (err) {
      log(state, `resize ${size.width}x${size.height} failed: ${describeError(err)}`);
      return describeError(err);
    }
    state.source = size;
    log(state, `source resized to ${size.width}x${size.height}`);
    sendToWindow(state, PREVIEW_CHECK_CHANNEL.config, configOf(state));
    return undefined;
  });

  ipcMain.handle(PREVIEW_CHECK_CHANNEL.setBounds, (_event, value: unknown) => {
    const size = toSize(value);
    if (!size) throw new Error("invalid bounds");
    state.bounds = size;
    registerPreview(state, bridge);
    sendToWindow(state, PREVIEW_CHECK_CHANNEL.config, configOf(state));
  });

  ipcMain.handle(PREVIEW_CHECK_CHANNEL.reopen, () => {
    const win = state.window;
    if (!win || win.isDestroyed()) return;
    log(state, "closing the window to reopen it");
    state.reopening = true;
    win.close();
  });
};

/**
 * Starts the preview check and returns its teardown (for `before-quit`).
 * Throws when the source bridge cannot be created.
 */
export const runPreviewCheck = async (): Promise<() => void> => {
  const bridge = await createTextureBridge({
    name: "Preview-Check",
    width: INITIAL_SOURCE.width,
    height: INITIAL_SOURCE.height,
    frameRate: 30,
    rendererUrl: rendererUrl("test-pattern.html"),
    // Frames are painted at the requested pixel size on HiDPI displays too,
    // so the page can compute the preview size the native tap should deliver.
    pixelExact: true,
  });
  bridge.on("error", (err) => console.error("[preview-check] bridge error:", err.message));

  const state: CheckState = {
    source: INITIAL_SOURCE,
    bounds: INITIAL_BOUNDS,
    window: undefined,
    forward: undefined,
    reopening: false,
    log: [],
  };
  registerHandlers(state, bridge);
  openCheckWindow(state, bridge);

  return () => {
    state.forward?.dispose();
    for (const channel of Object.values(PREVIEW_CHECK_CHANNEL)) ipcMain.removeHandler(channel);
    bridge.dispose();
  };
};
