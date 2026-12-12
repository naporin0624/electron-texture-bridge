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

  type WebContentsListener = (...args: never[]) => void;

  class MockBrowserWindow {
    webContents: {
      id: number;
      mainFrame: unknown;
      on: (event: string, listener: WebContentsListener) => void;
      emit: (event: string, ...args: unknown[]) => void;
    };
    loadFile = vi.fn(async () => undefined);
    close = vi.fn(() => {
      this._destroyed = true;
    });
    private _destroyed = false;
    private closedListeners: Array<() => void> = [];

    constructor(options: unknown) {
      mockBrowserWindowCtor(options);
      const listeners = new Map<string, WebContentsListener[]>();
      this.webContents = {
        id: nextWebContentsId++,
        mainFrame: { marker: "main-frame" },
        on: (event, listener) => {
          listeners.set(event, [...(listeners.get(event) ?? []), listener]);
        },
        /** Fire a webContents event the way Electron would. */
        emit: (event, ...args) => {
          for (const listener of listeners.get(event) ?? []) {
            (listener as (...a: unknown[]) => void)(...args);
          }
        },
      };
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
import { PreviewLoadError, TextureDeliveryError, TextureImportError } from "../errors";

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

type PreviewReadyListener = (event: { sender: { id: number } }, token?: unknown) => void;

/** The `preview-ready` listener most recently registered on ipcMain. */
const lastPreviewReadyListener = (): PreviewReadyListener => {
  const call = mockIpcMainOn.mock.calls.at(-1) as [string, PreviewReadyListener] | undefined;
  if (!call) throw new Error("expected a preview-ready listener to be registered");
  return call[1];
};

type MockWindow = Electron.BrowserWindow & {
  readonly webContents: { emit: (event: string, ...args: unknown[]) => void };
};

const openWindowOf = (manager: PreviewManager): MockWindow => {
  const win = manager.window;
  if (!win) throw new Error("expected window to be open");
  return win as MockWindow;
};

/** The `?t=` token of the page the window loaded last. */
const loadedToken = (win: Electron.BrowserWindow): number => {
  const call = vi.mocked(win.loadFile).mock.calls.at(-1);
  const token = call?.[1]?.query?.["t"];
  if (token === undefined) throw new Error("expected a page load with a token");
  return parseInt(token, 10);
};

/** The page of `win` acks "preview-ready" with a token (by default its last load's). */
const ackFrom = (win: Electron.BrowserWindow, token: unknown = loadedToken(win)): void => {
  lastPreviewReadyListener()({ sender: { id: win.webContents.id } }, token);
};

/** The URL of the page the window loaded last, as "did-start-navigation" reports it. */
const loadedURL = (win: Electron.BrowserWindow): string => {
  const call = vi.mocked(win.loadFile).mock.calls.at(-1);
  if (!call) throw new Error("expected a page load");
  const query = new URLSearchParams(call[1]?.query ?? {});
  return `file://${call[0]}?${query.toString()}`;
};

/** Electron's "did-start-navigation" for the main frame (legacy positional args). */
const startNavigation = (win: MockWindow, url: string, isInPlace = false, isMainFrame = true) => {
  win.webContents.emit(
    "did-start-navigation",
    { url, isSameDocument: isInPlace, isMainFrame },
    url,
    isInPlace,
    isMainFrame,
  );
};

/** Open the manager and simulate the renderer's `preview-ready` IPC ack. */
const openReadyManager = (onError: (error: Error) => void = () => {}): PreviewManager => {
  const manager = new PreviewManager(1920, 1080, undefined, onError);
  manager.open();
  const win = openWindowOf(manager);
  startNavigation(win, loadedURL(win));
  ackFrom(win);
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
      { query: { w: "1280", h: "720", t: "1" } },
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
      { query: { w: "640", h: "480", t: "2" } },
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

    lastPreviewReadyListener()({ sender: { id: win.webContents.id + 100 } }, loadedToken(win));
    manager.sendFrame({ textureInfo: makeTextureInfo() });
    await flushPromises();

    expect(mockSendSharedTexture).not.toHaveBeenCalled();
    manager.dispose();
  });

  it("waits for the new window's ack after the previous window was destroyed", async () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    const first = openWindowOf(manager);
    ackFrom(first);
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

    ackFrom(win);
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

describe("PreviewManager readiness follows the page, not the window (#291)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockImportSharedTexture.mockReturnValue({ release: vi.fn() });
    mockSendSharedTexture.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const sendOne = (manager: PreviewManager): void => {
    manager.sendFrame({ textureInfo: makeTextureInfo() });
  };

  it("loads each page with a new token", () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    const win = openWindowOf(manager);
    const first = loadedToken(win);

    manager.updateSize(1280, 720);

    expect(win.loadFile).toHaveBeenLastCalledWith(
      expect.stringMatching(/[\\/]assets[\\/]preview\.html$/),
      { query: { w: "1280", h: "720", t: `${first + 1}` } },
    );
    manager.dispose();
  });

  it("ignores an ack the old page sends after updateSize() started the reload", () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    const win = openWindowOf(manager);
    const oldToken = loadedToken(win);

    manager.updateSize(1280, 720);
    ackFrom(win, oldToken); // the old page finished its WebGPU init late
    sendOne(manager);

    expect(mockImportSharedTexture).not.toHaveBeenCalled();

    ackFrom(win);
    sendOne(manager);
    expect(mockImportSharedTexture).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("ignores an ack without a token", () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    const win = openWindowOf(manager);

    lastPreviewReadyListener()({ sender: { id: win.webContents.id } });
    ackFrom(win, "1");
    ackFrom(win, null);
    sendOne(manager);

    expect(mockImportSharedTexture).not.toHaveBeenCalled();
    manager.dispose();
  });

  it("stops sending when the page reloads itself, and reloads it with a new token", () => {
    const manager = openReadyManager();
    const win = openWindowOf(manager);
    const token = loadedToken(win);

    startNavigation(win, loadedURL(win)); // Ctrl+R: same URL, same token
    sendOne(manager);

    expect(mockImportSharedTexture).not.toHaveBeenCalled();
    // Not inside the navigation event: Electron fails such a load (#48004).
    expect(win.loadFile).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(loadedToken(win)).toBe(token + 1);

    ackFrom(win, token); // the replaced page's ack, still in flight
    sendOne(manager);
    expect(mockImportSharedTexture).not.toHaveBeenCalled();

    startNavigation(win, loadedURL(win)); // the manager's own reload starts
    ackFrom(win);
    sendOne(manager);
    expect(mockImportSharedTexture).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("does not reload again when its own load starts navigating", () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    const win = openWindowOf(manager);

    startNavigation(win, loadedURL(win));
    manager.updateSize(1280, 720);
    startNavigation(win, loadedURL(win));

    expect(win.loadFile).toHaveBeenCalledTimes(2);
    manager.dispose();
  });

  it.each([
    ["a malformed token", (url: string) => url.replace(/t=([0-9]+)/, "t=$1x")],
    ["a token with a leading zero", (url: string) => url.replace(/t=([0-9]+)/, "t=0$1")],
    ["no token", (url: string) => url.replace(/&?t=[0-9]+/, "")],
    ["a URL it cannot parse", () => "not a url"],
  ])("treats a navigation with %s as one it did not start", (_name, toURL) => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    const win = openWindowOf(manager);
    manager.updateSize(1280, 720); // token 2 is pending

    startNavigation(win, toURL(loadedURL(win)));
    vi.runAllTimers();

    expect(loadedToken(win)).toBe(3);
    manager.dispose();
  });

  it("accepts its own load with a multi-digit token", () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    const win = openWindowOf(manager);
    for (const width of [10, 11, 12, 13, 14, 15, 16, 17, 18]) manager.updateSize(width, 10);
    expect(loadedToken(win)).toBe(10);

    startNavigation(win, loadedURL(win));
    ackFrom(win);
    manager.sendFrame({ textureInfo: makeTextureInfo() });

    expect(win.loadFile).toHaveBeenCalledTimes(10);
    expect(mockImportSharedTexture).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("ignores in-page and subframe navigations", () => {
    const manager = openReadyManager();
    const win = openWindowOf(manager);

    startNavigation(win, `${loadedURL(win)}#x`, true);
    startNavigation(win, "about:blank", false, false);
    sendOne(manager);

    expect(mockImportSharedTexture).toHaveBeenCalledTimes(1);
    expect(win.loadFile).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("stops sending after the renderer crashes, even if its last ack arrives late", () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    const win = openWindowOf(manager);
    startNavigation(win, loadedURL(win));
    const token = loadedToken(win);

    win.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
    ackFrom(win, token); // sent before the crash
    sendOne(manager);

    expect(mockImportSharedTexture).not.toHaveBeenCalled();
    expect(win.loadFile).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("recovers after a crash when the page is reloaded", () => {
    const manager = openReadyManager();
    const win = openWindowOf(manager);

    win.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
    startNavigation(win, loadedURL(win)); // the user reloads the crashed page
    vi.runAllTimers();
    startNavigation(win, loadedURL(win)); // the manager's reload starts
    ackFrom(win);
    sendOne(manager);

    expect(mockImportSharedTexture).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("ignores navigations and crashes of a window it no longer tracks", () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    const first = openWindowOf(manager);
    first.close();
    manager.open();
    const second = openWindowOf(manager);
    startNavigation(second, loadedURL(second));
    ackFrom(second);

    startNavigation(first, loadedURL(first));
    first.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
    sendOne(manager);

    expect(mockImportSharedTexture).toHaveBeenCalledTimes(1);
    expect(second.loadFile).toHaveBeenCalledTimes(1);
    manager.dispose();
  });
});

describe("PreviewManager reloads outside Electron's navigation events (#291)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockImportSharedTexture.mockReturnValue({ release: vi.fn() });
    mockSendSharedTexture.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A ready manager whose page just reloaded itself; the reload is scheduled, not started. */
  const selfReloaded = () => {
    const manager = openReadyManager();
    const win = openWindowOf(manager);
    startNavigation(win, loadedURL(win));
    return { manager, win };
  };

  it("drops the scheduled reload when the window was closed before it ran", () => {
    const { manager, win } = selfReloaded();
    manager.close();
    vi.runAllTimers();

    expect(win.loadFile).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("drops the scheduled reload after dispose()", () => {
    const { manager, win } = selfReloaded();
    manager.dispose();
    vi.runAllTimers();

    expect(win.loadFile).toHaveBeenCalledTimes(1);
  });

  it("drops the scheduled reload when updateSize() reloaded first", () => {
    const { manager, win } = selfReloaded();
    manager.updateSize(1280, 720);
    vi.runAllTimers();

    expect(win.loadFile).toHaveBeenCalledTimes(2);
    expect(loadedToken(win)).toBe(3);
    manager.dispose();
  });

  it("drops the scheduled reload when the user destroyed the window before it ran", () => {
    const { manager, win } = selfReloaded();
    win.close(); // destroyed; its "closed" event has not arrived yet
    vi.runAllTimers();

    expect(win.loadFile).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("treats a loadFile that throws synchronously as a failed load", async () => {
    const onError = vi.fn();
    const manager = new PreviewManager(1920, 1080, undefined, onError);
    manager.open();
    const win = openWindowOf(manager);
    startNavigation(win, loadedURL(win));
    startNavigation(win, loadedURL(win)); // a self reload
    vi.mocked(win.loadFile).mockImplementationOnce(() => {
      throw new Error("boom");
    });

    expect(() => vi.runAllTimers()).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);

    expect(onError).toHaveBeenCalledTimes(1);
    const [error] = onError.mock.calls[0] ?? [];
    expect(error).toBeInstanceOf(PreviewLoadError);
    expect(error.name).toBe("PreviewLoadError");
    expect(error.message).toBe("boom"); // the original message, kept (errors.ts)
    expect(error.cause).toEqual(new Error("boom"));
    await vi.advanceTimersByTimeAsync(250);
    expect(win.loadFile).toHaveBeenCalledTimes(3);
    manager.dispose();
  });

  it("backs off 250 ms, 500 ms, 1 s, ... up to 5 s and reports the failure run once", async () => {
    const onError = vi.fn();
    const manager = new PreviewManager(1920, 1080, undefined, onError);
    manager.open();
    const win = openWindowOf(manager);
    vi.mocked(win.loadFile).mockRejectedValue(new Error("ERR_FILE_NOT_FOUND (-6)"));
    win.webContents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", loadedURL(win), true);

    const loadsAfter = async (ms: number): Promise<number> => {
      await vi.advanceTimersByTimeAsync(ms);
      return vi.mocked(win.loadFile).mock.calls.length;
    };
    // load 1 failed; retries at +250, +500, +1000, +2000, +4000, +5000, +5000
    expect(await loadsAfter(249)).toBe(1);
    expect(await loadsAfter(1)).toBe(2);
    expect(await loadsAfter(499)).toBe(2);
    expect(await loadsAfter(1)).toBe(3);
    expect(await loadsAfter(1000)).toBe(4);
    expect(await loadsAfter(2000)).toBe(5);
    expect(await loadsAfter(4000)).toBe(6);
    expect(await loadsAfter(4999)).toBe(6);
    expect(await loadsAfter(1)).toBe(7);
    expect(await loadsAfter(5000)).toBe(8);

    expect(onError).toHaveBeenCalledTimes(1);
    const [error] = onError.mock.calls[0] ?? [];
    expect(error).toBeInstanceOf(PreviewLoadError);
    expect(error.message).toMatch(/^preview page could not load: ERR_FILE_NOT_FOUND \(-6\) file:/);
    expect(error.cause).toBeInstanceOf(Error);
    expect(error.cause.message).toBe(error.message);
    // Readable later too: the preview opens before a bridge listener can attach.
    expect(manager.failure).toBe(error);
    manager.dispose();
  });

  it("starts a new failure run, reported again, after the page acked", async () => {
    const onError = vi.fn();
    const manager = new PreviewManager(1920, 1080, undefined, onError);
    manager.open();
    const win = openWindowOf(manager);
    win.webContents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", loadedURL(win), true);
    await vi.advanceTimersByTimeAsync(250);
    startNavigation(win, loadedURL(win));
    expect(manager.failure).toBeInstanceOf(PreviewLoadError);
    ackFrom(win); // the retry loaded
    expect(manager.failure).toBeNull();

    startNavigation(win, loadedURL(win)); // a self reload, scheduled at 0 ms
    await vi.advanceTimersByTimeAsync(0);
    win.webContents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", loadedURL(win), true);
    await vi.advanceTimersByTimeAsync(249);
    const before = vi.mocked(win.loadFile).mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);

    expect(onError).toHaveBeenCalledTimes(2);
    expect(vi.mocked(win.loadFile).mock.calls.length).toBe(before + 1);
    manager.dispose();
  });

  it("drops the scheduled reload when the window was replaced", () => {
    const { manager, win } = selfReloaded();
    win.close();
    manager.open();
    vi.runAllTimers();

    expect(win.loadFile).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("retries a rejected load with a new token after a delay, without an unhandled rejection", async () => {
    const onError = vi.fn();
    const manager = openReadyManager(onError);
    const win = openWindowOf(manager);
    startNavigation(win, loadedURL(win));
    vi.mocked(win.loadFile).mockRejectedValueOnce(new Error("ERR_FAILED (-2)"));
    await vi.advanceTimersByTimeAsync(0);
    expect(loadedToken(win)).toBe(2);

    await vi.advanceTimersByTimeAsync(249);
    expect(win.loadFile).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);

    expect(loadedToken(win)).toBe(3);
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(PreviewLoadError));
    startNavigation(win, loadedURL(win));
    ackFrom(win);
    manager.sendFrame({ textureInfo: makeTextureInfo() });
    expect(mockImportSharedTexture).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("retries when did-fail-load reports the current page, and ignores other failures", async () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    const win = openWindowOf(manager);
    const url = loadedURL(win);

    win.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", url, false); // a subframe
    win.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "about:blank", true); // no token
    await vi.runAllTimersAsync();
    expect(win.loadFile).toHaveBeenCalledTimes(1);

    win.webContents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", url, true);
    win.webContents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", url, true); // reported twice
    await vi.runAllTimersAsync();

    expect(win.loadFile).toHaveBeenCalledTimes(2);
    expect(loadedToken(win)).toBe(2);
    manager.dispose();
  });

  it("does not count a load issued before a crash as its own once it starts (#291 review)", () => {
    const manager = new PreviewManager(1920, 1080, undefined, () => {});
    manager.open();
    const win = openWindowOf(manager);
    const firstURL = loadedURL(win); // token 1, not started yet

    win.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
    startNavigation(win, firstURL); // the pre-crash load starts in a new renderer
    vi.runAllTimers();

    expect(loadedToken(win)).toBe(3);
    startNavigation(win, loadedURL(win));
    ackFrom(win);
    manager.sendFrame({ textureInfo: makeTextureInfo() });
    expect(mockImportSharedTexture).toHaveBeenCalledTimes(1);
    manager.dispose();
  });
});
