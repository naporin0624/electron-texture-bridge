import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TextureInfo } from "@napolab/texture-bridge-core";

// -- electron mock ----------------------------------------------------------
//
// PreviewManager talks to `BrowserWindow`, `ipcMain`, and `sharedTexture`.
// We stub all three so the module can be imported under vitest's node
// environment (no real Electron runtime) — same approach as bridge.test.ts.

const mockImportSharedTexture = vi.fn();
const mockSendSharedTexture = vi.fn();
const mockIpcMainOn = vi.fn();
const mockIpcMainRemoveListener = vi.fn();
const mockBrowserWindowCtor = vi.fn();

vi.mock("electron", () => {
  let nextWebContentsId = 1;

  class MockBrowserWindow {
    webContents: { id: number; mainFrame: unknown };
    loadFile = vi.fn();
    close = vi.fn(() => {
      this._destroyed = true;
    });
    private _destroyed = false;
    private closedListeners: Array<() => void> = [];

    constructor(options: unknown) {
      mockBrowserWindowCtor(options);
      this.webContents = { id: nextWebContentsId++, mainFrame: { marker: "main-frame" } };
    }

    isDestroyed(): boolean {
      return this._destroyed;
    }

    on(event: string, listener: () => void): void {
      if (event === "closed") this.closedListeners.push(listener);
    }

    /** Electron delivers "closed" on a later tick than `close()`. */
    fireClosed(): void {
      for (const listener of this.closedListeners) listener();
    }
  }

  return {
    BrowserWindow: MockBrowserWindow,
    ipcMain: {
      on: (event: string, listener: (event: { sender: { id: number } }) => void) =>
        mockIpcMainOn(event, listener),
      removeListener: (event: string, listener: unknown) =>
        mockIpcMainRemoveListener(event, listener),
    },
    sharedTexture: {
      importSharedTexture: (opts: unknown) => mockImportSharedTexture(opts),
      sendSharedTexture: (opts: unknown) => mockSendSharedTexture(opts),
    },
  };
});

import { PreviewManager } from "../preview-manager";
import { TextureDeliveryError, TextureImportError } from "../errors";

const flushPromises = async () => {
  for (const _ of Array.from({ length: 10 })) {
    await Promise.resolve();
  }
};

const makeTextureInfo = (): TextureInfo => ({
  pixelFormat: "bgra",
  codedSize: { width: 1920, height: 1080 },
  visibleRect: { x: 0, y: 0, width: 1920, height: 1080 },
  handle: {},
});

type PreviewReadyListener = (event: { sender: { id: number } }) => void;

/** The `preview-ready` listener most recently registered on ipcMain. */
const lastPreviewReadyListener = (): PreviewReadyListener => {
  const call = mockIpcMainOn.mock.calls.at(-1) as [string, PreviewReadyListener] | undefined;
  if (!call) throw new Error("expected a preview-ready listener to be registered");
  return call[1];
};

const openWindowOf = (manager: PreviewManager): Electron.BrowserWindow => {
  const win = manager.window;
  if (!win) throw new Error("expected window to be open");
  return win;
};

/** Open the manager and simulate the renderer's `preview-ready` IPC ack. */
const openReadyManager = (onError: (error: Error) => void = () => {}): PreviewManager => {
  const manager = new PreviewManager(1920, 1080, undefined, onError);
  manager.open();
  lastPreviewReadyListener()({ sender: { id: openWindowOf(manager).webContents.id } });
  return manager;
};

describe("PreviewManager.sendFrame", () => {
  const mockImported = { release: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    mockImportSharedTexture.mockReturnValue(mockImported);
    mockSendSharedTexture.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("swallows a synchronous throw from importSharedTexture", () => {
    mockImportSharedTexture.mockImplementation(() => {
      throw new Error("import boom");
    });

    const manager = openReadyManager();

    expect(() => manager.sendFrame({ textureInfo: makeTextureInfo() })).not.toThrow();
    expect(mockSendSharedTexture).not.toHaveBeenCalled();

    manager.dispose();
  });

  it("swallows a synchronous throw from sendSharedTexture after a successful import", async () => {
    mockImportSharedTexture.mockReturnValue(mockImported);
    mockSendSharedTexture.mockImplementation(() => {
      throw new Error("send boom");
    });

    const manager = openReadyManager();

    expect(() => manager.sendFrame({ textureInfo: makeTextureInfo() })).not.toThrow();
    await flushPromises();

    manager.dispose();
  });

  it("silently skips when importSharedTexture returns a falsy value", async () => {
    mockImportSharedTexture.mockReturnValue(undefined);

    const manager = openReadyManager();

    expect(() => manager.sendFrame({ textureInfo: makeTextureInfo() })).not.toThrow();
    await flushPromises();
    expect(mockSendSharedTexture).not.toHaveBeenCalled();

    manager.dispose();
  });

  it("happy path: imports, sends to the preview window, then releases the texture", async () => {
    mockImportSharedTexture.mockReturnValue(mockImported);
    mockSendSharedTexture.mockResolvedValue(undefined);

    const manager = openReadyManager();
    const win = manager.window;
    if (!win) throw new Error("expected window to be open");

    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();

    expect(mockSendSharedTexture).toHaveBeenCalledTimes(1);
    const sendArg = mockSendSharedTexture.mock.calls[0][0] as {
      frame: unknown;
      importedSharedTexture: unknown;
    };
    expect(sendArg.frame).toBe(win.webContents.mainFrame);
    expect(sendArg.importedSharedTexture).toBe(mockImported);
    expect(mockImported.release).toHaveBeenCalledTimes(1);

    manager.dispose();
  });
});

describe("PreviewManager window setup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("opens the preview with an isolated, non-sandboxed preload (preload requires the client bundle)", () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();

    expect(mockBrowserWindowCtor).toHaveBeenCalledTimes(1);
    const [options] = mockBrowserWindowCtor.mock.calls[0] as [
      { webPreferences: Record<string, unknown> },
    ];
    expect(options.webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    });
    expect(`${options.webPreferences.preload}`).toMatch(/[\\/]assets[\\/]preview-preload\.js$/);

    manager.dispose();
  });

  it("loads preview.html with the canvas size query", () => {
    const manager = new PreviewManager(1280, 720, undefined, () => {});
    manager.open();

    const win = manager.window;
    if (!win) throw new Error("expected window to be open");
    expect(win.loadFile).toHaveBeenCalledWith(
      expect.stringMatching(/[\\/]assets[\\/]preview\.html$/),
      { query: { w: "1280", h: "720" } },
    );

    manager.dispose();
  });

  it("updateSize reloads preview.html with the new size (the preload rebinds on reload)", () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();

    const win = manager.window;
    if (!win) throw new Error("expected window to be open");
    manager.updateSize(640, 480);

    expect(win.loadFile).toHaveBeenLastCalledWith(
      expect.stringMatching(/[\\/]assets[\\/]preview\.html$/),
      { query: { w: "640", h: "480" } },
    );

    manager.dispose();
  });
});

type ClosableWindow = { fireClosed: () => void };

const isClosable = (win: unknown): win is ClosableWindow =>
  typeof win === "object" && win !== null && "fireClosed" in win;

const fireClosed = (win: unknown): void => {
  if (!isClosable(win)) throw new Error("expected a mock BrowserWindow");
  win.fireClosed();
};

describe("PreviewManager close() then open() (#114)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const reopen = () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    const first = manager.window;
    const firstListener = mockIpcMainOn.mock.calls.at(-1)?.[1];
    manager.close();
    manager.open();
    const second = manager.window;
    const secondListener = mockIpcMainOn.mock.calls.at(-1)?.[1];
    if (!first || !second) throw new Error("expected both windows to open");
    return { manager, first, second, firstListener, secondListener };
  };

  it("keeps tracking the new window when the old window's closed event arrives late", () => {
    const { manager, first, second } = reopen();

    fireClosed(first);

    expect(manager.isOpen).toBe(true);
    expect(manager.window).toBe(second);

    manager.dispose();
  });

  it("removes each preview-ready listener together with its own window", () => {
    const { manager, first, firstListener, secondListener } = reopen();

    fireClosed(first);

    expect(mockIpcMainRemoveListener).toHaveBeenCalledWith("preview-ready", firstListener);
    expect(mockIpcMainRemoveListener).not.toHaveBeenCalledWith("preview-ready", secondListener);

    manager.dispose();
    expect(mockIpcMainRemoveListener).toHaveBeenCalledWith("preview-ready", secondListener);
  });

  it("dispose() closes the new window after the old window's closed event", () => {
    const { manager, first, second } = reopen();

    fireClosed(first);
    manager.dispose();

    expect(second.close).toHaveBeenCalledTimes(1);
  });
});

describe("PreviewManager open() and the preview-ready ack (#127)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockImportSharedTexture.mockReturnValue({ release: vi.fn() });
    mockSendSharedTexture.mockResolvedValue(undefined);
  });

  it("listens for the preview's ack on the preview-ready channel", () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();

    // The preload side of this channel is pinned in preview-assets.test.ts.
    expect(mockIpcMainOn).toHaveBeenCalledWith("preview-ready", expect.any(Function));

    manager.dispose();
  });

  it("opens a half-size window titled with the default title", () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();

    expect(mockBrowserWindowCtor).toHaveBeenCalledWith(
      expect.objectContaining({ width: 960, height: 540, title: "Preview (GPU Zero-Copy)" }),
    );

    manager.dispose();
  });

  it("opens one window however many times open() is called", () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    manager.open();

    expect(mockBrowserWindowCtor).toHaveBeenCalledTimes(1);
    expect(mockIpcMainOn).toHaveBeenCalledTimes(1);

    manager.dispose();
  });

  it("ignores a preview-ready ack from another WebContents", async () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    const win = openWindowOf(manager);

    lastPreviewReadyListener()({ sender: { id: win.webContents.id + 100 } });
    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();

    expect(mockSendSharedTexture).not.toHaveBeenCalled();
    manager.dispose();
  });

  it("waits for the new window's ack after the previous window was destroyed", async () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    const first = openWindowOf(manager);
    lastPreviewReadyListener()({ sender: { id: first.webContents.id } });
    first.close(); // destroyed by the user; "closed" has not arrived yet

    manager.open();
    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();

    expect(mockBrowserWindowCtor).toHaveBeenCalledTimes(2);
    expect(mockSendSharedTexture).not.toHaveBeenCalled();
    manager.dispose();
  });
});

describe("PreviewManager teardown (#127)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("dispose() removes the preview-ready listener and closes the window", () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    const win = openWindowOf(manager);
    const listener = lastPreviewReadyListener();

    manager.dispose();

    expect(mockIpcMainRemoveListener).toHaveBeenCalledWith("preview-ready", listener);
    expect(win.close).toHaveBeenCalledTimes(1);
    expect(manager.isOpen).toBe(false);
    expect(manager.window).toBeNull();
  });

  it("forgets the window and its listener when the user closes it", () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    const win = openWindowOf(manager);
    const listener = lastPreviewReadyListener();

    win.close();
    fireClosed(win);

    expect(manager.window).toBeNull();
    expect(mockIpcMainRemoveListener).toHaveBeenCalledWith("preview-ready", listener);

    manager.dispose();
    // Already removed with its window: dispose() has nothing left to remove.
    expect(mockIpcMainRemoveListener).toHaveBeenCalledTimes(1);
  });
});

describe("PreviewManager.updateSize reload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockImportSharedTexture.mockReturnValue({ release: vi.fn() });
    mockSendSharedTexture.mockResolvedValue(undefined);
  });

  it("does not send frames while the preview page reloads, until it acks preview-ready again", () => {
    const manager = openReadyManager();
    const win = openWindowOf(manager);

    manager.updateSize(1280, 720);
    manager.sendFrame({ textureInfo: makeTextureInfo() });

    expect(mockImportSharedTexture).not.toHaveBeenCalled();

    lastPreviewReadyListener()({ sender: { id: win.webContents.id } });
    manager.sendFrame({ textureInfo: makeTextureInfo() });

    expect(mockImportSharedTexture).toHaveBeenCalledTimes(1);

    manager.dispose();
  });
});

describe("PreviewManager preview failure reporting (#253)", () => {
  const mockImported = { release: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    mockImportSharedTexture.mockReturnValue(mockImported);
    mockSendSharedTexture.mockResolvedValue(undefined);
  });

  it("reports an import failure once as a TextureImportError with the cause", async () => {
    const cause = new Error("import boom");
    mockImportSharedTexture.mockImplementation(() => {
      throw cause;
    });
    const onError = vi.fn();
    const manager = openReadyManager(onError);

    manager.sendFrame({ textureInfo: makeTextureInfo() });
    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();

    expect(onError).toHaveBeenCalledTimes(1);
    const [reported] = onError.mock.calls[0] as [Error];
    expect(reported).toBeInstanceOf(TextureImportError);
    expect(reported.message).toBe("import boom");
    expect(reported.cause).toBe(cause);

    manager.dispose();
  });

  it("reports a send failure once as a TextureDeliveryError with the cause", async () => {
    const cause = new Error("send boom");
    mockSendSharedTexture.mockRejectedValue(cause);
    const onError = vi.fn();
    const manager = openReadyManager(onError);

    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();
    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();

    expect(onError).toHaveBeenCalledTimes(1);
    const [reported] = onError.mock.calls[0] as [Error];
    expect(reported).toBeInstanceOf(TextureDeliveryError);
    expect(reported.message).toBe("send boom");
    expect(reported.cause).toBe(cause);
    expect(mockImported.release).toHaveBeenCalledTimes(2);

    manager.dispose();
  });

  it("reports the same failure again after a successful send in between", async () => {
    mockSendSharedTexture.mockRejectedValueOnce(new Error("first"));
    mockSendSharedTexture.mockResolvedValueOnce(undefined);
    mockSendSharedTexture.mockRejectedValueOnce(new Error("second"));
    const onError = vi.fn();
    const manager = openReadyManager(onError);

    for (const _ of [1, 2, 3]) {
      manager.sendFrame({ textureInfo: makeTextureInfo() });
      await flushPromises();
    }

    expect(onError.mock.calls.map((call) => (call[0] as Error).message)).toEqual([
      "first",
      "second",
    ]);

    manager.dispose();
  });

  it("exposes the reported failure through `failure` until a send succeeds", async () => {
    mockSendSharedTexture.mockRejectedValueOnce(new Error("first"));
    mockSendSharedTexture.mockRejectedValueOnce(new Error("second"));
    mockSendSharedTexture.mockResolvedValueOnce(undefined);
    const onError = vi.fn();
    const manager = openReadyManager(onError);
    expect(manager.failure).toBeNull();

    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();
    const [reported] = onError.mock.calls[0] as [Error];
    expect(manager.failure).toBe(reported);

    // The same stage again keeps the first error of the streak and is not reported.
    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(manager.failure).toBe(reported);

    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();
    expect(manager.failure).toBeNull();

    manager.dispose();
  });

  it("keeps the failure across updateSize()", async () => {
    mockImportSharedTexture.mockImplementation(() => {
      throw new Error("import boom");
    });
    const onError = vi.fn();
    const manager = openReadyManager(onError);

    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();
    manager.updateSize(1280, 720);

    expect(manager.failure).toBe(onError.mock.calls[0]?.[0]);
    manager.dispose();
  });

  it("clears the failure on close() and ignores a result that settles afterwards", async () => {
    const pending = { reject: (_error: Error): void => {} };
    mockSendSharedTexture.mockRejectedValueOnce(new Error("first"));
    mockSendSharedTexture.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          pending.reject = reject;
        }),
    );
    const onError = vi.fn();
    const manager = openReadyManager(onError);

    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();
    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();
    expect(manager.failure).not.toBeNull();

    manager.close();
    expect(manager.failure).toBeNull();
    pending.reject(new Error("late"));
    await flushPromises();

    expect(manager.failure).toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("starts a re-opened window without a failure and ignores the old window's results", async () => {
    const pending = { reject: (_error: Error): void => {} };
    mockSendSharedTexture.mockRejectedValueOnce(new Error("first"));
    mockSendSharedTexture.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          pending.reject = reject;
        }),
    );
    const onError = vi.fn();
    const manager = openReadyManager(onError);

    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();
    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();
    expect(manager.failure).not.toBeNull();

    // The user closes the window from the title bar; open() replaces it.
    openWindowOf(manager).close();
    manager.open();
    expect(manager.failure).toBeNull();

    pending.reject(new Error("late from the old window"));
    await flushPromises();

    expect(manager.failure).toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("clears the failure on dispose()", async () => {
    mockSendSharedTexture.mockRejectedValue(new Error("send boom"));
    const manager = openReadyManager();

    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();
    expect(manager.failure).not.toBeNull();

    manager.dispose();
    expect(manager.failure).toBeNull();
  });

  it("does not report a failure that settles after dispose", async () => {
    const pending = { reject: (_error: Error): void => {} };
    mockSendSharedTexture.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          pending.reject = reject;
        }),
    );
    const onError = vi.fn();
    const manager = openReadyManager(onError);

    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();
    manager.dispose();
    pending.reject(new Error("late"));
    await flushPromises();

    expect(onError).not.toHaveBeenCalled();
  });
});
