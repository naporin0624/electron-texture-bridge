import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `TextureBridge.previewFailure` (#253) with the real PreviewManager: the
// preview opens and paints reach it before `createTextureBridge()` resolves,
// so a failure can be reported before anyone could attach a "previewError"
// listener. Reporting is change-only, so the getter is how callers see it.

type Listener = (...args: never[]) => void;

const ipcListeners: Array<(event: { sender: { id: number } }, token?: unknown) => void> = [];
const windows: MockWindow[] = [];
const pendingLoad = { resolve: (): void => {} };

type MockWindow = {
  readonly webContents: {
    readonly id: number;
    readonly mainFrame: unknown;
    readonly handlers: Map<string, Listener>;
  };
};

vi.mock("electron", () => {
  let nextID = 1;
  class MockBrowserWindow {
    readonly webContents;
    private destroyed = false;
    setSize = vi.fn();
    loadFile = vi.fn(async () => undefined);
    loadURL = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          pendingLoad.resolve = resolve;
        }),
    );
    close = vi.fn(() => {
      this.destroyed = true;
    });
    destroy = vi.fn(() => {
      this.destroyed = true;
    });
    constructor() {
      const handlers = new Map<string, Listener>();
      this.webContents = {
        id: nextID++,
        mainFrame: {},
        handlers,
        setFrameRate: vi.fn(),
        on: (event: string, handler: Listener) => {
          handlers.set(event, handler);
        },
      };
      windows.push(this);
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
    on = vi.fn();
  }
  return {
    app: { isReady: () => true },
    BrowserWindow: MockBrowserWindow,
    ipcMain: {
      on: (_channel: string, listener: (event: { sender: { id: number } }) => void) => {
        ipcListeners.push(listener);
      },
      removeListener: vi.fn(),
    },
    screen: { getPrimaryDisplay: () => ({ scaleFactor: 1 }) },
  };
});

vi.mock("@napolab/texture-bridge-core", () => ({
  TextureSender: class MockTextureSender {
    stop = vi.fn();
  },
  sendTextureFromPaintEvent: vi.fn(() => undefined),
}));

const mockImportTexture = vi.fn();
const mockSendImportedTexture = vi.fn();

vi.mock("@napolab/texture-bridge-core/electron", () => ({
  importTexture: (info: unknown) => mockImportTexture(info),
  sendImportedTexture: (frame: unknown, imported: unknown) =>
    mockSendImportedTexture(frame, imported),
  forwardSharedTexture: vi.fn(async () => undefined),
}));

import { BrowserWindow } from "electron";
import { TextureSender } from "@napolab/texture-bridge-core";
import { createTextureBridgeWith } from "../bridge";
import { TextureImportError } from "../errors";

const flushPromises = async () => {
  for (const _ of Array.from({ length: 10 })) {
    await Promise.resolve();
  }
};

const create = createTextureBridgeWith({
  createWindow: (options) => new BrowserWindow(options),
  createSender: (name, width, height) => new TextureSender(name, width, height),
});

const textureInfo = {
  pixelFormat: "bgra",
  codedSize: { width: 16, height: 9 },
  visibleRect: { x: 0, y: 0, width: 16, height: 9 },
  handle: {},
};

/** The render window is created first, the preview window second. */
const windowAt = (index: number): MockWindow => {
  const win = windows[index];
  if (!win) throw new Error(`expected window #${index}`);
  return win;
};

const paint = (): void => {
  const handler = windowAt(0).webContents.handlers.get("paint");
  if (!handler) throw new Error("expected a paint handler");
  (handler as (event: unknown) => void)({ texture: { textureInfo, release: vi.fn() } });
};

const ackPreview = (): void => {
  const listener = ipcListeners.at(-1);
  if (!listener) throw new Error("expected a preview-ready listener");
  // The preview window's first page carries token 1 (#291).
  listener({ sender: { id: windowAt(1).webContents.id } }, 1);
};

/** Start creating a bridge with a preview, and fail one preview import before it resolves. */
const createWithEarlyFailure = async (cause: Error) => {
  mockImportTexture.mockImplementation(() => {
    throw cause;
  });
  const pending = create({
    name: "t",
    width: 16,
    height: 9,
    rendererUrl: "http://localhost/",
    preview: { enabled: true },
  });
  ackPreview();
  paint();
  await flushPromises();
  pendingLoad.resolve();
  return pending;
};

describe("TextureBridge.previewFailure (#253)", () => {
  beforeEach(() => {
    windows.length = 0;
    ipcListeners.length = 0;
    mockImportTexture.mockReset();
    mockSendImportedTexture.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows a failure reported before createTextureBridge() resolved", async () => {
    const cause = new Error("import boom");
    const bridge = await createWithEarlyFailure(cause);

    const failure = bridge.previewFailure;
    expect(failure).toBeInstanceOf(TextureImportError);
    expect(failure?.cause).toBe(cause);
    bridge.dispose();
  });

  it("does not re-emit the same failure to a listener attached later", async () => {
    const bridge = await createWithEarlyFailure(new Error("import boom"));
    const seen: Error[] = [];
    bridge.on("previewError", (error) => seen.push(error));

    paint();
    await flushPromises();

    expect(seen).toEqual([]);
    expect(bridge.previewFailure).toBeInstanceOf(TextureImportError);
    bridge.dispose();
  });

  it("clears after a frame reaches the preview", async () => {
    const bridge = await createWithEarlyFailure(new Error("import boom"));
    mockImportTexture.mockReturnValue({ release: vi.fn() });
    mockSendImportedTexture.mockResolvedValue(undefined);

    paint();
    await flushPromises();

    expect(bridge.previewFailure).toBeNull();
    bridge.dispose();
  });

  it("resets when the preview is closed and re-opened", async () => {
    const bridge = await createWithEarlyFailure(new Error("import boom"));

    bridge.closePreview();
    expect(bridge.previewFailure).toBeNull();

    bridge.openPreview();
    expect(bridge.previewFailure).toBeNull();
    bridge.dispose();
  });

  it("is null after dispose()", async () => {
    const bridge = await createWithEarlyFailure(new Error("import boom"));

    bridge.dispose();

    expect(bridge.previewFailure).toBeNull();
  });

  it("is null without a preview", async () => {
    const pending = create({ name: "t", width: 16, height: 9, rendererUrl: "http://localhost/" });
    pendingLoad.resolve();
    const bridge = await pending;

    expect(bridge.previewFailure).toBeNull();
    bridge.dispose();
  });
});
