import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The bridge's side of #253: PreviewManager reports delivery failures through
// the `onError` it is constructed with, and the bridge turns them into
// "previewError" events. PreviewManager itself is covered in
// preview-manager.test.ts; here it is replaced so the test can drive onError.

const constructed: Array<{ readonly onError: (error: Error) => void }> = [];

vi.mock("../preview-manager", () => ({
  PreviewManager: class MockPreviewManager {
    readonly window = null;
    readonly isOpen = true;
    open = vi.fn();
    close = vi.fn();
    dispose = vi.fn();
    sendFrame = vi.fn();
    updateSize = vi.fn();
    constructor(
      _width: number,
      _height: number,
      _options: unknown,
      onError: (error: Error) => void,
    ) {
      constructed.push({ onError });
    }
  },
}));

vi.mock("electron", () => ({
  app: { isReady: () => true },
  BrowserWindow: class MockBrowserWindow {
    setSize = vi.fn();
    webContents = { on: vi.fn(), setFrameRate: vi.fn() };
    loadURL = vi.fn(async () => undefined);
    loadFile = vi.fn(async () => undefined);
    isDestroyed(): boolean {
      return false;
    }
    close = vi.fn();
    destroy = vi.fn();
  },
  screen: { getPrimaryDisplay: () => ({ scaleFactor: 1 }) },
}));

vi.mock("@napolab/texture-bridge-core", () => ({
  TextureSender: class MockTextureSender {
    stop = vi.fn();
  },
  sendTextureFromPaintEvent: vi.fn(),
}));

vi.mock("@napolab/texture-bridge-core/electron", () => ({
  forwardSharedTexture: vi.fn(),
}));

import { BrowserWindow } from "electron";
import { TextureSender } from "@napolab/texture-bridge-core";
import { TextureImportError } from "../errors";
import { createTextureBridgeWith } from "../bridge";

const baseOpts = { name: "t", width: 16, height: 9, rendererUrl: "http://localhost/" };

const makeBridge = async () =>
  createTextureBridgeWith({
    createWindow: (options) => new BrowserWindow(options),
    createSender: (name, width, height) => new TextureSender(name, width, height),
  })({ ...baseOpts, preview: { enabled: true } });

/** The onError the bridge handed to the PreviewManager it created. */
const reportPreviewFailure = (error: Error): void => {
  const manager = constructed.at(-1);
  if (!manager) throw new Error("expected the bridge to create a PreviewManager");
  manager.onError(error);
};

describe("TextureBridge previewError (#253)", () => {
  beforeEach(() => {
    constructed.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("emits previewError with the failure the preview manager reports", async () => {
    const bridge = await makeBridge();
    const seen: Error[] = [];
    bridge.on("previewError", (error) => seen.push(error));
    const failure = new TextureImportError("import boom");

    reportPreviewFailure(failure);

    expect(seen).toEqual([failure]);
    bridge.dispose();
  });

  it("does not throw when nobody listens", async () => {
    const bridge = await makeBridge();

    expect(() => reportPreviewFailure(new Error("unheard"))).not.toThrow();
    bridge.dispose();
  });

  it("keeps reporting after a listener throws", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const bridge = await makeBridge();
    const seen: string[] = [];
    bridge.on("previewError", (error) => {
      seen.push(error.message);
      throw new Error("listener boom");
    });

    expect(() => reportPreviewFailure(new Error("first"))).not.toThrow();
    expect(() => reportPreviewFailure(new Error("second"))).not.toThrow();

    expect(seen).toEqual(["first", "second"]);
    expect(consoleError).toHaveBeenCalledWith(
      "[texture-bridge] previewError listener threw:",
      expect.objectContaining({ message: "listener boom" }),
    );
    bridge.dispose();
  });
});
