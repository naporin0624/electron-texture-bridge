// Preview check preload (#355). contextIsolation stays on, like the preview
// strip: each `forwardPreviewFrames` frame arrives through
// `consumePreviewFrames(ipcRenderer)` and is transferred to the page; the
// buttons reach the main process through `window.previewCheck`.

import { contextBridge, ipcRenderer } from "electron";
import { consumePreviewFrames } from "@napolab/texture-bridge-renderer/client";

import { PREVIEW_CHECK_CHANNEL } from "../shared/preview-check-ipc";
import type { PreviewCheckApi, PreviewCheckMessage } from "../shared/preview-check-ipc";
import type { Size } from "../shared/preview-check";

const post = (message: PreviewCheckMessage, transfer: Transferable[] = []): void => {
  window.postMessage(message, "*", transfer);
};

consumePreviewFrames(ipcRenderer, {
  onFrame: (frame) => {
    post(
      { type: "preview-check-frame", width: frame.width, height: frame.height, data: frame.data },
      [frame.data.buffer],
    );
  },
  onError: (error) => {
    console.error("[preview-check]", error);
  },
});

ipcRenderer.on(PREVIEW_CHECK_CHANNEL.config, (_event, config) => {
  post({ type: "preview-check-config", config });
});

ipcRenderer.on(PREVIEW_CHECK_CHANNEL.status, (_event, entry) => {
  post({ type: "preview-check-status", entry });
});

const api: PreviewCheckApi = {
  getConfig: () => ipcRenderer.invoke(PREVIEW_CHECK_CHANNEL.getConfig),
  getLog: () => ipcRenderer.invoke(PREVIEW_CHECK_CHANNEL.getLog),
  resizeSource: (size: Size) => ipcRenderer.invoke(PREVIEW_CHECK_CHANNEL.resizeSource, size),
  setBounds: (size: Size) => ipcRenderer.invoke(PREVIEW_CHECK_CHANNEL.setBounds, size),
  reopen: () => ipcRenderer.invoke(PREVIEW_CHECK_CHANNEL.reopen),
};

contextBridge.exposeInMainWorld("previewCheck", api);
