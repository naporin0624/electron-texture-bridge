import { EventEmitter } from "events";
import { afterEach, describe, expect, it, vi } from "vitest";

// Lifecycle of TextureBridgeImpl (#123): resize(), dispose(), openPreview() /
// closePreview(), the preview tap's bookkeeping and the createTextureBridge
// wiring. PreviewManager is mocked so the bridge's calls into it are visible.

vi.mock("electron", () => ({
  app: { isReady: () => true },
  BrowserWindow: class MockBrowserWindow {
    setSize = vi.fn();
    webContents = { on: vi.fn(), setFrameRate: vi.fn() };
    loadURL = vi.fn(async () => undefined);
    loadFile = vi.fn(async () => undefined);
    destroyed = false;
    isDestroyed(): boolean {
      return this.destroyed;
    }
    destroy = vi.fn();
  },
  screen: { getPrimaryDisplay: () => ({ scaleFactor: 1 }) },
}));

vi.mock("@napolab/texture-bridge-core", () => ({
  TextureSender: class MockTextureSender {
    stop = vi.fn();
    setPreview = vi.fn();
    pollPreview = vi.fn(() => false);
  },
  sendTextureFromPaintEvent: vi.fn(),
}));

vi.mock("@napolab/texture-bridge-core/electron", () => ({
  importTexture: vi.fn(),
  forwardSharedTexture: vi.fn(async () => undefined),
}));

// Every PreviewManager the bridge constructs, with the arguments it got.
const previewInstances: Array<{
  readonly args: readonly unknown[];
  readonly open: ReturnType<typeof vi.fn>;
  readonly close: ReturnType<typeof vi.fn>;
}> = [];

vi.mock("../preview-manager", () => ({
  PreviewManager: class MockPreviewManager {
    open = vi.fn();
    close = vi.fn();
    dispose = vi.fn();
    updateSize = vi.fn();
    sendFrame = vi.fn();
    window = null;
    constructor(...args: unknown[]) {
      previewInstances.push({ args, open: this.open, close: this.close });
    }
  },
}));

import { createTextureBridgeWith, TextureBridgeImpl } from "../bridge";
import { MAX_CORRECTION_ATTEMPTS, SETTLE_FRAMES } from "../frame-size-correction";
import { BrowserWindow } from "electron";
import { sendTextureFromPaintEvent, TextureSender } from "@napolab/texture-bridge-core";
import { PreviewManager } from "../preview-manager";
import type { PaintTexture } from "@napolab/texture-bridge-core";
import type { TextureBridgeOptions } from "../types";

type Sender = InstanceType<typeof TextureSender>;
type MockWindow = BrowserWindow & { destroyed: boolean };

const baseOpts: TextureBridgeOptions = {
  name: "test",
  width: 1920,
  height: 1080,
  rendererUrl: "https://example.test/renderer.html",
};

const realPlatform = process.platform;

afterEach(() => {
  previewInstances.length = 0;
  Object.defineProperty(process, "platform", { value: realPlatform });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(sendTextureFromPaintEvent).mockReset();
});

const setPlatform = (platform: NodeJS.Platform): void => {
  Object.defineProperty(process, "platform", { value: platform });
};

const makeWindow = (): MockWindow => new BrowserWindow() as MockWindow;

const makeTarget = (): Electron.WebContents => {
  const emitter = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    send: vi.fn(),
  });
  const wc: unknown = emitter;
  return wc as Electron.WebContents;
};

const setPreviewOf = (sender: Sender): ReturnType<typeof vi.fn> =>
  vi.mocked(sender.setPreview) as unknown as ReturnType<typeof vi.fn>;

const pollOf = (sender: Sender): ReturnType<typeof vi.fn> =>
  vi.mocked(sender.pollPreview) as unknown as ReturnType<typeof vi.fn>;

const paint = (bridge: TextureBridgeImpl): void => {
  bridge.handlePaint({ texture: { textureInfo: {} as never, release: vi.fn() } });
};

/** A createSender that records every sender it builds and fails on the listed calls (1-based). */
const recordingCreateSender = (failOnCalls: readonly number[] = []) => {
  const built: Sender[] = [];
  const createSender = vi.fn((): Sender => {
    const call = createSender.mock.calls.length;
    if (failOnCalls.includes(call)) throw new Error(`sender #${call} failed`);
    const sender = new TextureSender("t", 1, 1);
    built.push(sender);
    return sender;
  });
  return { built, createSender };
};

const previewStub = (): {
  readonly manager: PreviewManager;
  readonly updateSize: ReturnType<typeof vi.fn>;
} => {
  const updateSize = vi.fn();
  const stub: unknown = { updateSize, dispose: vi.fn(), sendFrame: vi.fn() };
  return { manager: stub as PreviewManager, updateSize };
};

describe("TextureBridgeImpl.resize", () => {
  it("stops the old sender before constructing the new one (Spout names must be unique)", () => {
    const original = new TextureSender("t", 1920, 1080);
    const createSender = vi.fn(() => new TextureSender("t", 1, 1));
    const bridge = new TextureBridgeImpl(
      makeWindow(),
      original,
      null,
      baseOpts,
      "unit-scale",
      createSender,
    );

    bridge.resize(1280, 720);

    expect(original.stop).toHaveBeenCalledTimes(1);
    expect(createSender).toHaveBeenCalledWith("test", 1280, 720);
    const stopOrder = vi.mocked(original.stop).mock.invocationCallOrder[0] ?? Infinity;
    const createOrder = createSender.mock.invocationCallOrder[0] ?? -Infinity;
    expect(stopOrder).toBeLessThan(createOrder);
  });

  it("resizes the preview window and emits 'resize' with the new size", () => {
    const preview = previewStub();
    const bridge = new TextureBridgeImpl(
      makeWindow(),
      new TextureSender("t", 1920, 1080),
      preview.manager,
      baseOpts,
      "unit-scale",
      () => new TextureSender("t", 1, 1),
    );
    const onResize = vi.fn();
    bridge.on("resize", onResize);

    bridge.resize(1280, 720);

    expect(preview.updateSize).toHaveBeenCalledWith(1280, 720);
    expect(onResize).toHaveBeenCalledWith(1280, 720);
  });

  it("does nothing after dispose()", () => {
    const win = makeWindow();
    const original = new TextureSender("t", 1920, 1080);
    const createSender = vi.fn(() => new TextureSender("t", 1, 1));
    const bridge = new TextureBridgeImpl(win, original, null, baseOpts, "unit-scale", createSender);
    bridge.dispose();
    vi.mocked(original.stop).mockClear();

    bridge.resize(1280, 720);

    expect(win.setSize).not.toHaveBeenCalled();
    expect(original.stop).not.toHaveBeenCalled();
    expect(createSender).not.toHaveBeenCalled();
  });

  it("re-applies the preview tap on the restored sender when the new sender fails", () => {
    const { built, createSender } = recordingCreateSender([1]);
    const bridge = new TextureBridgeImpl(
      makeWindow(),
      new TextureSender("t", 1920, 1080),
      null,
      baseOpts,
      "unit-scale",
      createSender,
    );
    bridge.forwardPreviewFrames(makeTarget(), { width: 384, height: 216 });

    expect(() => bridge.resize(1280, 720)).toThrow("sender #1 failed");

    const [restored] = built;
    if (!restored) throw new Error("the rollback did not build a sender");
    expect(setPreviewOf(restored)).toHaveBeenCalledWith(384, 216, expect.any(Function));
  });
});

describe("TextureBridgeImpl.dispose", () => {
  it("does not destroy a render window that is already destroyed", () => {
    const win = makeWindow();
    win.destroyed = true;
    const bridge = new TextureBridgeImpl(win, new TextureSender("t", 1920, 1080), null, baseOpts);

    bridge.dispose();

    expect(win.destroy).not.toHaveBeenCalled();
    expect(bridge.isDisposed).toBe(true);
  });

  it("leaves the native preview tap alone when it was never enabled", () => {
    const sender = new TextureSender("t", 1920, 1080);
    const bridge = new TextureBridgeImpl(makeWindow(), sender, null, baseOpts);

    bridge.dispose();

    expect(setPreviewOf(sender)).not.toHaveBeenCalled();
    expect(sender.stop).toHaveBeenCalledTimes(1);
  });

  it("emits 'disposed' and then removes every listener", () => {
    const bridge = new TextureBridgeImpl(
      makeWindow(),
      new TextureSender("t", 1920, 1080),
      null,
      baseOpts,
    );
    const onDisposed = vi.fn();
    bridge.on("disposed", onDisposed);
    bridge.on("resize", vi.fn());

    bridge.dispose();

    expect(onDisposed).toHaveBeenCalledTimes(1);
    expect(bridge.eventNames()).toEqual([]);
  });

  it("disposes through Symbol.dispose", () => {
    const win = makeWindow();
    const bridge = new TextureBridgeImpl(win, new TextureSender("t", 1920, 1080), null, baseOpts);

    bridge[Symbol.dispose]();

    expect(bridge.isDisposed).toBe(true);
    expect(win.destroy).toHaveBeenCalledTimes(1);
  });
});

const makeReleaseTestBridge = (): TextureBridgeImpl =>
  new TextureBridgeImpl(makeWindow(), new TextureSender("t", 1920, 1080), null, baseOpts);

const collectErrors = (bridge: TextureBridgeImpl): Error[] => {
  const errors: Error[] = [];
  bridge.on("error", (error) => {
    errors.push(error);
  });
  return errors;
};

// `PaintTexture.release` is optional, so every handlePaint path must cope
// with a texture that has no release() — and with no texture at all.
describe("TextureBridgeImpl.handlePaint — textures without release()", () => {
  it("drops a paint without a texture after dispose", () => {
    const bridge = makeReleaseTestBridge();
    bridge.dispose();

    expect(() => bridge.handlePaint({})).not.toThrow();
  });

  it("drops a release-less texture after dispose", () => {
    const bridge = makeReleaseTestBridge();
    bridge.dispose();

    expect(() => bridge.handlePaint({ texture: { textureInfo: {} as never } })).not.toThrow();
    expect(sendTextureFromPaintEvent).not.toHaveBeenCalled();
  });

  it("reports no-texture for a release-less texture without textureInfo", () => {
    const bridge = makeReleaseTestBridge();
    const errors = collectErrors(bridge);
    const onDropped = vi.fn();
    bridge.on("frameDropped", onDropped);

    // Electron can deliver a texture without textureInfo, which PaintTexture
    // cannot express — hence the two-step cast (same as bridge.test.ts).
    const defective: unknown = {};
    expect(() => bridge.handlePaint({ texture: defective as PaintTexture })).not.toThrow();

    expect(onDropped).toHaveBeenCalledWith({ reason: "no-texture" });
    expect(errors).toEqual([]);
  });

  it("sends a release-less texture without emitting 'error'", () => {
    const bridge = makeReleaseTestBridge();
    const errors = collectErrors(bridge);

    expect(() => bridge.handlePaint({ texture: { textureInfo: {} as never } })).not.toThrow();

    expect(sendTextureFromPaintEvent).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
  });
});

describe("TextureBridgeImpl.openPreview / closePreview", () => {
  it("creates the preview window once, with the bridge's size and preview options", () => {
    const opts: TextureBridgeOptions = { ...baseOpts, preview: { title: "P" } };
    const bridge = new TextureBridgeImpl(makeWindow(), new TextureSender("t", 1, 1), null, opts);

    bridge.openPreview();
    bridge.openPreview();

    expect(previewInstances).toHaveLength(1);
    const [instance] = previewInstances;
    expect(instance?.args).toEqual([1920, 1080, { title: "P" }, expect.any(Function)]);
    expect(instance?.open).toHaveBeenCalledTimes(2);
  });

  it("closes the preview window it opened", () => {
    const bridge = new TextureBridgeImpl(
      makeWindow(),
      new TextureSender("t", 1, 1),
      null,
      baseOpts,
    );
    bridge.openPreview();

    bridge.closePreview();

    expect(previewInstances[0]?.close).toHaveBeenCalledTimes(1);
  });

  it("ignores closePreview() when no preview was ever opened", () => {
    const bridge = new TextureBridgeImpl(
      makeWindow(),
      new TextureSender("t", 1, 1),
      null,
      baseOpts,
    );

    expect(() => bridge.closePreview()).not.toThrow();
  });

  it("does not open a preview after dispose()", () => {
    const bridge = new TextureBridgeImpl(
      makeWindow(),
      new TextureSender("t", 1, 1),
      null,
      baseOpts,
    );
    bridge.dispose();

    bridge.openPreview();

    expect(previewInstances).toHaveLength(0);
    expect(bridge.previewWindow).toBeNull();
  });
});

describe("TextureBridgeImpl preview tap bounds", () => {
  it("re-applies the tap when only the height changes", () => {
    const sender = new TextureSender("t", 1920, 1080);
    const bridge = new TextureBridgeImpl(makeWindow(), sender, null, baseOpts);
    const oldest = bridge.forwardPreviewFrames(makeTarget(), { width: 384, height: 216 });
    bridge.forwardPreviewFrames(makeTarget(), { width: 384, height: 288 });

    oldest.dispose();

    expect(setPreviewOf(sender)).toHaveBeenLastCalledWith(384, 288, expect.any(Function));
    expect(setPreviewOf(sender)).toHaveBeenCalledTimes(2);
  });

  it("re-applies the tap when only the width changes", () => {
    const sender = new TextureSender("t", 1920, 1080);
    const bridge = new TextureBridgeImpl(makeWindow(), sender, null, baseOpts);
    const oldest = bridge.forwardPreviewFrames(makeTarget(), { width: 384, height: 216 });
    bridge.forwardPreviewFrames(makeTarget(), { width: 512, height: 216 });

    oldest.dispose();

    expect(setPreviewOf(sender)).toHaveBeenLastCalledWith(512, 216, expect.any(Function));
    expect(setPreviewOf(sender)).toHaveBeenCalledTimes(2);
  });
});

describe("TextureBridgeImpl preview polling defaults", () => {
  it("polls for the readback by default on Windows", () => {
    vi.useFakeTimers();
    setPlatform("win32");
    const sender = new TextureSender("t", 1920, 1080);
    const bridge = new TextureBridgeImpl(makeWindow(), sender, null, baseOpts);
    bridge.forwardPreviewFrames(makeTarget(), { width: 384, height: 216 });

    paint(bridge);
    vi.advanceTimersByTime(100);

    expect(pollOf(sender)).toHaveBeenCalledTimes(1);
  });

  it("does not poll by default on macOS", () => {
    vi.useFakeTimers();
    setPlatform("darwin");
    const sender = new TextureSender("t", 1920, 1080);
    const bridge = new TextureBridgeImpl(makeWindow(), sender, null, baseOpts);
    bridge.forwardPreviewFrames(makeTarget(), { width: 384, height: 216 });

    paint(bridge);
    vi.advanceTimersByTime(100);

    expect(pollOf(sender)).not.toHaveBeenCalled();
  });

  it("does not keep the process alive for a pending poll", () => {
    const unref = vi.fn();
    const timer: unknown = { unref };
    vi.spyOn(globalThis, "setTimeout").mockReturnValue(timer as ReturnType<typeof setTimeout>);
    const bridge = new TextureBridgeImpl(
      makeWindow(),
      new TextureSender("t", 1920, 1080),
      null,
      baseOpts,
      "unit-scale",
      () => new TextureSender("t", 1, 1),
      true,
    );
    bridge.forwardPreviewFrames(makeTarget(), { width: 384, height: 216 });

    paint(bridge);

    expect(unref).toHaveBeenCalledTimes(1);
  });

  it("skips a poll that fires after resize() lost the preview tap", () => {
    vi.useFakeTimers();
    const rebuilt = new TextureSender("t", 1, 1);
    setPreviewOf(rebuilt).mockImplementation(() => {
      throw new Error("tap unavailable");
    });
    const bridge = new TextureBridgeImpl(
      makeWindow(),
      new TextureSender("t", 1920, 1080),
      null,
      baseOpts,
      "unit-scale",
      () => rebuilt,
      true,
    );
    bridge.forwardPreviewFrames(makeTarget(), { width: 384, height: 216 });
    paint(bridge);

    bridge.resize(1280, 720);
    vi.advanceTimersByTime(100);

    expect(pollOf(rebuilt)).not.toHaveBeenCalled();
  });
});

describe("createTextureBridgeWith — preview and paint wiring", () => {
  const deps = {
    createWindow: () => new BrowserWindow(),
    createSender: () => new TextureSender("t", 1, 1),
  };

  it("does not create a preview window when preview.enabled is false", async () => {
    await createTextureBridgeWith(deps)({ ...baseOpts, preview: { enabled: false } });

    expect(previewInstances).toHaveLength(0);
  });

  it("creates and opens a preview window when preview options are given", async () => {
    await createTextureBridgeWith(deps)({ ...baseOpts, preview: {} });

    expect(previewInstances).toHaveLength(1);
    expect(previewInstances[0]?.open).toHaveBeenCalledTimes(1);
  });
});

describe("TextureBridgeImpl frame size correction (#111)", () => {
  const paintSized = (bridge: TextureBridgeImpl, width: number, height: number): void => {
    bridge.handlePaint({
      texture: { textureInfo: { codedSize: { width, height } } as never, release: vi.fn() },
    });
  };

  const paintMany = (bridge: TextureBridgeImpl, count: number, width: number, height: number) => {
    for (const _ of Array.from({ length: count })) paintSized(bridge, width, height);
  };

  const bridgeWith = ({
    win,
    options = baseOpts,
    policy = "unit-scale",
    platform = "win32",
    createSender = () => new TextureSender("t", 1, 1),
  }: {
    win: MockWindow;
    options?: TextureBridgeOptions;
    policy?: "unit-scale" | "device-scale";
    platform?: NodeJS.Platform;
    createSender?: (name: string, width: number, height: number) => Sender;
  }): TextureBridgeImpl =>
    new TextureBridgeImpl(
      win,
      new TextureSender("t", 1920, 1080),
      null,
      options,
      policy,
      createSender,
      false,
      platform,
    );

  it("sets the window smaller when frames come out one pixel too large", () => {
    const win = makeWindow();
    paintSized(bridgeWith({ win }), 1921, 1081);
    expect(win.setSize).toHaveBeenCalledExactlyOnceWith(1919, 1079);
  });

  it("is on by default and with correctFrameSize: true", () => {
    const win = makeWindow();
    paintSized(bridgeWith({ win, options: { ...baseOpts, correctFrameSize: true } }), 1921, 1081);
    expect(win.setSize).toHaveBeenCalledExactlyOnceWith(1919, 1079);
  });

  it("does nothing with correctFrameSize: false", () => {
    const win = makeWindow();
    paintSized(bridgeWith({ win, options: { ...baseOpts, correctFrameSize: false } }), 1921, 1081);
    expect(win.setSize).not.toHaveBeenCalled();
  });

  it.each<NodeJS.Platform>(["darwin", "linux"])("does nothing on %s", (platform) => {
    const win = makeWindow();
    paintSized(bridgeWith({ win, platform }), 1921, 1081);
    expect(win.setSize).not.toHaveBeenCalled();
  });

  it("does nothing under the device-scale policy (DIP and px differ there)", () => {
    const win = makeWindow();
    paintSized(bridgeWith({ win, policy: "device-scale" }), 1921, 1081);
    expect(win.setSize).not.toHaveBeenCalled();
  });

  it("still sends the mismatched frame", () => {
    paintSized(bridgeWith({ win: makeWindow() }), 1921, 1081);
    expect(sendTextureFromPaintEvent).toHaveBeenCalledOnce();
  });

  it(`skips the ${SETTLE_FRAMES} paints after its setSize (frames still in flight)`, () => {
    const win = makeWindow();
    const bridge = bridgeWith({ win });
    paintSized(bridge, 1921, 1081);
    paintMany(bridge, SETTLE_FRAMES, 1921, 1081);
    expect(win.setSize).toHaveBeenCalledOnce();
    paintSized(bridge, 1921, 1081);
    expect(win.setSize).toHaveBeenCalledTimes(2);
  });

  it("does not touch a window that was destroyed under it", () => {
    const win = makeWindow();
    const bridge = bridgeWith({ win });
    win.destroyed = true;
    paintSized(bridge, 1921, 1081);
    expect(win.setSize).not.toHaveBeenCalled();
  });

  it("does nothing for a paint without codedSize", () => {
    const win = makeWindow();
    paint(bridgeWith({ win }));
    expect(win.setSize).not.toHaveBeenCalled();
  });

  it("starts over after resize(): the new size, a fresh budget, old frames skipped", () => {
    const win = makeWindow();
    const bridge = bridgeWith({ win });
    for (const _ of Array.from({ length: MAX_CORRECTION_ATTEMPTS })) {
      paintSized(bridge, 1921, 1080);
      paintMany(bridge, SETTLE_FRAMES, 1920, 1080);
    }
    bridge.resize(1280, 720);
    vi.mocked(win.setSize).mockClear();
    paintMany(bridge, SETTLE_FRAMES, 1921, 1080); // painted before the resize
    expect(win.setSize).not.toHaveBeenCalled();
    paintSized(bridge, 1281, 721);
    expect(win.setSize).toHaveBeenCalledExactlyOnceWith(1279, 719);
  });

  // #189: frames of the old size still in flight after a 1 px resize().
  it("does not correct a 1px resize() from in-flight frames of the old size (#189)", () => {
    const win = makeWindow();
    const bridge = bridgeWith({ win });
    bridge.resize(1919, 1080);
    vi.mocked(win.setSize).mockClear();
    paintSized(bridge, 1920, 1080);
    paintMany(bridge, 2, 1919, 1080);
    expect(win.setSize).not.toHaveBeenCalled();
  });

  it("does not correct after dispose()", () => {
    const win = makeWindow();
    const bridge = bridgeWith({ win });
    bridge.dispose();
    paintSized(bridge, 1921, 1081);
    expect(win.setSize).not.toHaveBeenCalled();
  });

  it("does not correct when a paint listener disposed the bridge mid-paint", () => {
    const win = makeWindow();
    const bridge = bridgeWith({ win });
    bridge.on("error", () => {
      bridge.dispose();
    });
    vi.mocked(sendTextureFromPaintEvent).mockImplementationOnce(() => {
      throw new Error("send failed");
    });
    paintSized(bridge, 1921, 1081);
    expect(win.setSize).not.toHaveBeenCalled();
  });

  it("releases the texture and sends the frame even when the correcting setSize throws", () => {
    const win = makeWindow();
    vi.mocked(win.setSize).mockImplementationOnce(() => {
      throw new Error("setSize failed");
    });
    const bridge = bridgeWith({ win });
    const release = vi.fn();
    expect(() => {
      bridge.handlePaint({
        texture: { textureInfo: { codedSize: { width: 1921, height: 1081 } } as never, release },
      });
    }).toThrow("setSize failed");
    expect(release).toHaveBeenCalledOnce();
    expect(sendTextureFromPaintEvent).toHaveBeenCalledOnce();
  });

  it("corrects toward the restored size after a failed resize", () => {
    const win = makeWindow();
    const { createSender } = recordingCreateSender([1]);
    const bridge = bridgeWith({ win, createSender });
    expect(() => bridge.resize(1280, 720)).toThrow("sender #1 failed");
    vi.mocked(win.setSize).mockClear();
    paintMany(bridge, SETTLE_FRAMES, 1921, 1081);
    expect(win.setSize).not.toHaveBeenCalled();
    paintSized(bridge, 1921, 1081);
    expect(win.setSize).toHaveBeenCalledExactlyOnceWith(1919, 1079);
  });
});
