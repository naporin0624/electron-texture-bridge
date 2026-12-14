import { EventEmitter } from "events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type MockFrame = {
  readonly width: number;
  readonly height: number;
  readonly pixelFormat: string;
  readonly ownerPid: number;
  readonly handle: Buffer;
};

type MockImported = {
  readonly id: number;
  readonly release: ReturnType<typeof vi.fn>;
};

type SendCall = {
  readonly frame: unknown;
  readonly imported: MockImported;
  readonly args: readonly unknown[];
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
};

const mockReceiver = {
  /** Records each native `new TextureReceiver(...)` call. */
  construct: vi.fn<(senderName: string, appName?: string, serverUuid?: string) => void>(),
  receiveSharedTexture: vi.fn<() => MockFrame | null>().mockReturnValue(null),
  stop: vi.fn(),
  setFlipY: vi.fn<(flip: boolean) => void>(),
  onSharedTexture:
    vi.fn<
      (
        callback: ((frame: MockFrame) => void) | null,
        onError?: ((error: Error) => void) | null,
      ) => void
    >(),
};

/** Every imported texture minted by the mock, in import order. */
const importedTextures: MockImported[] = [];
const mintImported = (_opts: unknown): MockImported => {
  const imported = { id: importedTextures.length, release: vi.fn() };
  importedTextures.push(imported);
  return imported;
};
const mockImportSharedTexture = vi.fn(mintImported);

/** Every `sendSharedTexture` call, settled manually through resolve/reject. */
const sendCalls: SendCall[] = [];
/** mainFrames whose sends resolve immediately instead of waiting. */
const autoResolveFrames = new Set<unknown>();

const mockSendSharedTexture = vi.fn(
  (opts: { frame: unknown; importedSharedTexture: MockImported }, ...args: unknown[]) =>
    new Promise<void>((resolve, reject) => {
      sendCalls.push({
        frame: opts.frame,
        imported: opts.importedSharedTexture,
        args,
        resolve,
        reject,
      });
      if (autoResolveFrames.has(opts.frame)) resolve();
    }),
);

vi.mock("electron", () => ({
  sharedTexture: {
    importSharedTexture: (opts: unknown) => mockImportSharedTexture(opts),
    sendSharedTexture: (
      opts: { frame: unknown; importedSharedTexture: MockImported },
      ...args: unknown[]
    ) => mockSendSharedTexture(opts, ...args),
  },
}));

const mockCloseNativeHandle = vi.fn<(handle: Buffer) => void>();

vi.mock("@napolab/texture-bridge-core", () => ({
  TextureReceiver: class MockTextureReceiver {
    constructor(senderName: string, appName?: string, serverUuid?: string) {
      mockReceiver.construct(senderName, appName, serverUuid);
    }
    receiveSharedTexture = mockReceiver.receiveSharedTexture;
    stop = mockReceiver.stop;
    setFlipY = mockReceiver.setFlipY;
    onSharedTexture = mockReceiver.onSharedTexture;
  },
  closeNativeHandle: (handle: Buffer) => mockCloseNativeHandle(handle),
}));

import { createSharedTextureReceiver } from "../shared-texture-receiver";
import {
  FrameReceiveError,
  ReceiverStoppedError,
  TextureDeliveryError,
  TextureImportError,
} from "../errors";

type TargetStub = {
  readonly webContents: Electron.WebContents;
  readonly mainFrame: object;
  /** Mark destroyed and fire "destroyed", like Electron does. */
  destroy(): void;
};

const makeTarget = (): TargetStub => {
  const mainFrame = {};
  let destroyed = false;
  const emitter = Object.assign(new EventEmitter(), {
    mainFrame,
    isDestroyed: () => destroyed,
  });
  const stub: unknown = emitter;
  return {
    webContents: stub as Electron.WebContents,
    mainFrame,
    destroy: () => {
      destroyed = true;
      emitter.emit("destroyed");
    },
  };
};

/** Captured before any test installs fake timers, so it always runs a real macrotask. */
const realSetImmediate = globalThis.setImmediate;

/** Wait one real macrotask — long enough for Node to report unhandled rejections. */
const nextMacrotask = (): Promise<void> =>
  new Promise((resolve) => {
    realSetImmediate(resolve);
  });

type RejectionCapture = {
  readonly reasons: unknown[];
  restore(): void;
};

/**
 * Take over `unhandledRejection` for one test so an expected rejection is
 * recorded instead of failing the run, then hand the event back to Vitest.
 */
const captureUnhandledRejections = (): RejectionCapture => {
  const previous = process.listeners("unhandledRejection");
  const reasons: unknown[] = [];
  const record = (reason: unknown): void => {
    reasons.push(reason);
  };
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", record);
  return {
    reasons,
    restore: () => {
      process.off("unhandledRejection", record);
      for (const listener of previous) process.on("unhandledRejection", listener);
    },
  };
};

/** A live WebContents whose page has no main frame yet (e.g. mid-navigation). */
const makeFramelessTarget = (): Electron.WebContents => {
  const stub: unknown = Object.assign(new EventEmitter(), {
    mainFrame: null,
    isDestroyed: () => false,
  });
  return stub as Electron.WebContents;
};

const makeFrame = (byte: number): MockFrame => ({
  width: 1920,
  height: 1080,
  pixelFormat: "bgra",
  ownerPid: 1234,
  handle: Buffer.alloc(8, byte),
});

const flushPromises = async () => {
  for (const _ of Array.from({ length: 20 })) {
    await Promise.resolve();
  }
};

/** Push callbacks registered via `onSharedTexture(fn)`, oldest first. */
const registeredCallbacks = (): Array<(frame: MockFrame) => void> =>
  mockReceiver.onSharedTexture.mock.calls
    .map(([callback]) => callback)
    .filter((callback) => callback !== null);

/** The push callback most recently registered via `onSharedTexture(fn)`. */
const capturedCallback = (): ((frame: MockFrame) => void) => {
  const last = registeredCallbacks().at(-1);
  if (!last) throw new Error("onSharedTexture was never called with a callback");
  return last;
};

/** The `onError` most recently registered with a push callback (#220). */
const capturedOnError = (): ((error: Error) => void) => {
  const last = mockReceiver.onSharedTexture.mock.calls
    .filter(([callback]) => callback !== null)
    .at(-1);
  const onError = last?.[1];
  if (!onError) throw new Error("onSharedTexture was never called with an onError callback");
  return onError;
};

/** A native push rejection as the addon hands it to `onError`. */
const nativeRejection = (code: string): Error =>
  Object.assign(new Error(`onSharedTexture: dropping frames (${code})`), { code });

/** How many times the push subscription was dropped (`onSharedTexture(null)`). */
const unsubscribeCount = (): number =>
  mockReceiver.onSharedTexture.mock.calls.filter(([callback]) => callback === null).length;

const sendsTo = (target: TargetStub): SendCall[] =>
  sendCalls.filter((call) => call.frame === target.mainFrame);

const importedAt = (index: number): MockImported => {
  const imported = importedTextures[index];
  if (!imported) throw new Error(`no imported texture #${index}`);
  return imported;
};

const sendAt = (calls: readonly SendCall[], index: number): SendCall => {
  const call = calls[index];
  if (!call) throw new Error(`no send #${index}`);
  return call;
};

const closedHandles = (): Buffer[] => mockCloseNativeHandle.mock.calls.map(([handle]) => handle);

const timesClosed = (handle: Buffer): number =>
  closedHandles().filter((closed) => closed.equals(handle)).length;

const throwImportFailure = (): never => {
  throw new Error("import failed");
};

/**
 * Run `settle` (which makes a listener throw while a send's outcome is
 * consumed) and return the unhandled rejections it caused.
 */
const settleWithRejections = async (settle: () => void): Promise<readonly unknown[]> => {
  const rejections = captureUnhandledRejections();
  try {
    settle();
    await flushPromises();
    await nextMacrotask();
  } finally {
    rejections.restore();
  }
  return rejections.reasons;
};

/** Push frames 1 and 2 so a busy primary queues import #1 while an idle forward takes it. */
const queueSecondFrameOnPrimary = async (push: (frame: MockFrame) => void): Promise<void> => {
  push(makeFrame(0x1));
  await flushPromises();
  push(makeFrame(0x2));
  await flushPromises();
};

const originalPlatform = process.platform;
const setPlatform = (p: NodeJS.Platform) => {
  Object.defineProperty(process, "platform", { value: p, configurable: true });
};

describe("SharedTextureReceiverBridge lifecycle", () => {
  beforeEach(() => {
    setPlatform("linux");
    vi.useFakeTimers();
    vi.clearAllMocks();
    importedTextures.length = 0;
    sendCalls.length = 0;
    autoResolveFrames.clear();
    mockImportSharedTexture.mockImplementation(mintImported);
    mockReceiver.receiveSharedTexture.mockReturnValue(null);
    mockReceiver.onSharedTexture.mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    setPlatform(originalPlatform);
  });

  // -- restart ----------------------------------------------------------------

  it("receives again after stop() then start() in poll mode", async () => {
    const target = makeTarget();
    autoResolveFrames.add(target.mainFrame);
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "poll",
      pollIntervalMs: 10,
      target: target.webContents,
    });
    bridge.start();
    bridge.stop();

    bridge.start();
    mockReceiver.receiveSharedTexture.mockReturnValueOnce(makeFrame(0x1));
    await vi.advanceTimersByTimeAsync(15);

    expect(sendsTo(target)).toHaveLength(1);
    bridge.dispose();
  });

  it("leaves no poll timer behind after stop()", () => {
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "poll",
      pollIntervalMs: 10,
    });
    bridge.start();
    expect(vi.getTimerCount()).toBe(1);

    bridge.stop();

    expect(vi.getTimerCount()).toBe(0);
    bridge.dispose();
  });

  it("counts FPS from zero after a restart", async () => {
    const target = makeTarget();
    autoResolveFrames.add(target.mainFrame);
    const fps = vi.fn();
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: target.webContents,
    });
    bridge.on("fps", fps);
    bridge.start();
    capturedCallback()(makeFrame(0x1));
    await flushPromises();
    bridge.stop();

    await vi.advanceTimersByTimeAsync(5000);
    bridge.start();
    capturedCallback()(makeFrame(0x2));
    await flushPromises();
    // The frame before the restart must not count: 2 frames over 5s would
    // report 0.4 here.
    expect(fps).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    capturedCallback()(makeFrame(0x3));
    await flushPromises();
    expect(fps.mock.calls).toEqual([[2]]);

    bridge.dispose();
  });

  // -- push subscription --------------------------------------------------------

  it("drops the push subscription once, however many times it is stopped", () => {
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: makeTarget().webContents,
    });
    bridge.start();
    bridge.stop();
    bridge.dispose();

    expect(unsubscribeCount()).toBe(1);
  });

  it("never touches the push subscription in poll mode", () => {
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "poll",
      target: makeTarget().webContents,
    });
    bridge.start();
    bridge.dispose();

    expect(mockReceiver.onSharedTexture).not.toHaveBeenCalled();
  });

  it("releases a pushed frame that arrives after stop() without importing it", () => {
    const target = makeTarget();
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: target.webContents,
    });
    bridge.start();
    const push = capturedCallback();
    bridge.stop();

    const late = makeFrame(0x7);
    push(late);

    expect(timesClosed(late.handle)).toBe(1);
    expect(mockImportSharedTexture).not.toHaveBeenCalled();
    expect(sendCalls).toHaveLength(0);
    bridge.dispose();
  });

  // -- held frames and per-target queues ---------------------------------------

  it("releases a target's queued frame when a held frame replaces it and that import fails", async () => {
    const primary = makeTarget();
    const extra = makeTarget();
    const errors = vi.fn();
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: primary.webContents,
    });
    bridge.on("error", errors);
    bridge.forwardFrames(extra.webContents);
    bridge.start();
    const push = capturedCallback();

    push(makeFrame(0x1)); // both targets sending frame 1
    await flushPromises();
    sendAt(sendsTo(extra), 0).resolve(); // extra idle, primary still busy
    await flushPromises();
    push(makeFrame(0x2)); // extra sends 2, primary queues 2
    await flushPromises();
    push(makeFrame(0x3)); // both busy: 3 is held
    await flushPromises();

    mockImportSharedTexture.mockImplementationOnce(throwImportFailure);
    sendAt(sendsTo(primary), 0).resolve(); // held 3 wins over queued 2, its import fails
    await flushPromises();
    sendAt(sendsTo(extra), 1).resolve();
    await flushPromises();

    expect(errors).toHaveBeenCalledWith(expect.any(TextureImportError));
    // Frame 2 was dropped from primary's queue, so its last reference went
    // with extra's send.
    expect(importedAt(1).release).toHaveBeenCalledTimes(1);
    expect(sendsTo(primary)).toHaveLength(1);
    bridge.dispose();
  });

  it("skips a queued frame for a primary target destroyed while it was sending", async () => {
    const primary = makeTarget();
    const extra = makeTarget();
    autoResolveFrames.add(extra.mainFrame);
    const errors = vi.fn();
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: primary.webContents,
    });
    bridge.on("error", errors);
    bridge.forwardFrames(extra.webContents);
    bridge.start();
    const push = capturedCallback();

    push(makeFrame(0x1));
    await flushPromises();
    push(makeFrame(0x2)); // primary busy: queues 2
    await flushPromises();
    primary.destroy();
    sendAt(sendsTo(primary), 0).resolve();
    await flushPromises();

    expect(sendsTo(primary)).toHaveLength(1);
    expect(errors).not.toHaveBeenCalled();
    expect(importedAt(1).release).toHaveBeenCalledTimes(1);
    bridge.dispose();
  });

  // -- a throwing listener does not strand a queued frame (#165) ---------------

  it("sends the primary's queued frame, then a newer one, after a failed send with no 'error' listener", async () => {
    const primary = makeTarget();
    const extra = makeTarget();
    autoResolveFrames.add(extra.mainFrame);
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: primary.webContents,
    });
    bridge.forwardFrames(extra.webContents);
    bridge.start();
    const push = capturedCallback();
    await queueSecondFrameOnPrimary(push);

    const reasons = await settleWithRejections(() => {
      sendAt(sendsTo(primary), 0).reject(new Error("send failed"));
    });
    // With no "error" listener, EventEmitter rethrows the failed send's error
    // itself; it still surfaces, but no longer strands the queued frame.
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toBeInstanceOf(TextureDeliveryError);
    expect(reasons[0]).toMatchObject({ message: "send failed" });
    expect(sendsTo(primary).map((call) => call.imported.id)).toEqual([0, 1]);

    push(makeFrame(0x3)); // primary busy with frame 2: queues 3
    await flushPromises();
    sendAt(sendsTo(primary), 1).resolve();
    await flushPromises();

    expect(sendsTo(primary).map((call) => call.imported.id)).toEqual([0, 1, 2]);
    bridge.dispose();
    expect(importedAt(1).release).toHaveBeenCalledTimes(1);
  });

  it("sends the primary's queued frame when the 'error' listener throws", async () => {
    const primary = makeTarget();
    const extra = makeTarget();
    autoResolveFrames.add(extra.mainFrame);
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: primary.webContents,
    });
    const listenerError = new Error("error listener failed");
    bridge.on("error", () => {
      throw listenerError;
    });
    bridge.forwardFrames(extra.webContents);
    bridge.start();
    await queueSecondFrameOnPrimary(capturedCallback());

    const reasons = await settleWithRejections(() => {
      sendAt(sendsTo(primary), 0).reject(new Error("send failed"));
    });

    expect(reasons).toEqual([listenerError]);
    expect(sendsTo(primary).map((call) => call.imported.id)).toEqual([0, 1]);
    bridge.dispose();
  });

  it("sends the primary's queued frame when the 'fps' listener throws", async () => {
    vi.setSystemTime(0);
    const primary = makeTarget();
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: primary.webContents,
    });
    const listenerError = new Error("fps listener failed");
    bridge.on("fps", () => {
      throw listenerError;
    });
    // A forward with no main frame is skipped at once and never marks a frame
    // delivered, so the primary's send is the one that ticks fps — and the
    // forward stays idle, so frame 2 fans out while the primary queues it.
    bridge.forwardFrames(makeFramelessTarget());
    bridge.start();
    await queueSecondFrameOnPrimary(capturedCallback());
    vi.setSystemTime(1000);

    const reasons = await settleWithRejections(() => {
      sendAt(sendsTo(primary), 0).resolve();
    });

    expect(reasons).toEqual([listenerError]);
    expect(sendsTo(primary).map((call) => call.imported.id)).toEqual([0, 1]);
    bridge.dispose();
  });

  it("sends the primary's queued frame, then a newer one, when releasing the sent import throws", async () => {
    const primary = makeTarget();
    const extra = makeTarget();
    autoResolveFrames.add(extra.mainFrame);
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: primary.webContents,
    });
    bridge.on("error", vi.fn());
    bridge.forwardFrames(extra.webContents);
    bridge.start();
    const push = capturedCallback();
    await queueSecondFrameOnPrimary(push);
    const releaseError = new Error("release failed");
    // The primary holds the last reference to import #0, so its settle releases it.
    importedAt(0).release.mockImplementation(() => {
      throw releaseError;
    });

    const reasons = await settleWithRejections(() => {
      sendAt(sendsTo(primary), 0).resolve();
    });

    expect(reasons).toEqual([releaseError]);
    expect(sendsTo(primary).map((call) => call.imported.id)).toEqual([0, 1]);

    push(makeFrame(0x3)); // primary busy with frame 2: queues 3
    await flushPromises();
    sendAt(sendsTo(primary), 1).resolve();
    await flushPromises();

    expect(sendsTo(primary).map((call) => call.imported.id)).toEqual([0, 1, 2]);
    bridge.dispose();
  });

  // -- a throwing release() does not hide the send's outcome (#175) -------------

  it("reports a forward's delivery to onStatus when releasing the sent import throws", async () => {
    const forward = makeTarget();
    const statuses = vi.fn();
    const bridge = createSharedTextureReceiver({ senderName: "test", mode: "push" });
    bridge.forwardFrames(forward.webContents, { onStatus: statuses });
    bridge.start();
    capturedCallback()(makeFrame(0x1));
    await flushPromises();
    const releaseError = new Error("release failed");
    importedAt(0).release.mockImplementation(() => {
      throw releaseError;
    });

    const reasons = await settleWithRejections(() => {
      sendAt(sendsTo(forward), 0).resolve();
    });

    expect(reasons).toEqual([releaseError]);
    expect(statuses).toHaveBeenLastCalledWith({ ok: true });
    bridge.dispose();
  });

  it("ticks fps for a delivered frame when releasing its import throws", async () => {
    vi.setSystemTime(0);
    const primary = makeTarget();
    const fps = vi.fn();
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: primary.webContents,
    });
    bridge.on("fps", fps);
    bridge.start();
    const push = capturedCallback();
    push(makeFrame(0x1));
    await flushPromises();
    sendAt(sendsTo(primary), 0).resolve();
    await flushPromises();
    vi.setSystemTime(1000);
    push(makeFrame(0x2));
    await flushPromises();
    const releaseError = new Error("release failed");
    importedAt(1).release.mockImplementation(() => {
      throw releaseError;
    });

    const reasons = await settleWithRejections(() => {
      sendAt(sendsTo(primary), 1).resolve();
    });

    expect(reasons).toEqual([releaseError]);
    expect(fps).toHaveBeenCalledOnce();
    bridge.dispose();
  });

  it("counts a failed send toward the breaker when releasing its import throws", async () => {
    const primary = makeTarget();
    const errors = vi.fn();
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: primary.webContents,
    });
    bridge.on("error", errors);
    bridge.start();
    const push = capturedCallback();
    const releaseError = new Error("release failed");

    const rejections = captureUnhandledRejections();
    try {
      for (const index of Array.from({ length: 10 }, (_, i) => i)) {
        push(makeFrame(index + 1));
        await flushPromises();
        importedAt(index).release.mockImplementation(() => {
          throw releaseError;
        });
        sendAt(sendsTo(primary), index).reject(new Error(`send failed ${index}`));
        await flushPromises();
      }
      await nextMacrotask();
    } finally {
      rejections.restore();
    }

    expect(rejections.reasons).toEqual(Array.from({ length: 10 }, () => releaseError));
    expect(errors.mock.calls.filter(([e]) => e instanceof TextureDeliveryError)).toHaveLength(10);
    expect(errors.mock.calls.filter(([e]) => e instanceof ReceiverStoppedError)).toHaveLength(1);
    expect(unsubscribeCount()).toBe(1);
    bridge.dispose();
  });

  it("surfaces both throws as one AggregateError when release and a listener both throw", async () => {
    const primary = makeTarget();
    const listenerError = new Error("error listener failed");
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: primary.webContents,
    });
    bridge.on("error", () => {
      throw listenerError;
    });
    bridge.start();
    capturedCallback()(makeFrame(0x1));
    await flushPromises();
    const releaseError = new Error("release failed");
    importedAt(0).release.mockImplementation(() => {
      throw releaseError;
    });

    const reasons = await settleWithRejections(() => {
      sendAt(sendsTo(primary), 0).reject(new Error("send failed"));
    });

    expect(reasons).toHaveLength(1);
    const [thrown] = reasons;
    expect(thrown).toBeInstanceOf(AggregateError);
    if (!(thrown instanceof AggregateError)) return;
    expect(thrown.errors).toEqual([releaseError, listenerError]);
    expect(thrown.message).toBe("several steps threw");
    bridge.dispose();
  });

  // -- bookkeeping runs before user listeners (#168, #169) ----------------------

  it("trips the circuit breaker on failed sends even with no 'error' listener", async () => {
    const primary = makeTarget();
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: primary.webContents,
    });
    bridge.start();
    const push = capturedCallback();

    const rejections = captureUnhandledRejections();
    try {
      for (const index of Array.from({ length: 10 }, (_, i) => i)) {
        push(makeFrame(index + 1));
        await flushPromises();
        sendAt(sendsTo(primary), index).reject(new Error(`send failed ${index}`));
        await flushPromises();
      }
      await nextMacrotask();
    } finally {
      rejections.restore();
    }

    // Each failed send still surfaces (EventEmitter rethrows with no listener),
    // and the tenth one stops the receiver. The stop notice has no listener
    // either, so it surfaces as its own rejection after the ten (#172).
    expect(rejections.reasons).toHaveLength(11);
    expect(rejections.reasons.filter((r) => r instanceof TextureDeliveryError)).toHaveLength(10);
    expect(rejections.reasons.filter((r) => r instanceof ReceiverStoppedError)).toHaveLength(1);
    expect(unsubscribeCount()).toBe(1);
    bridge.dispose();
  });

  it("announces the breaker stop even when the triggering 'error' listener throws", async () => {
    const primary = makeTarget();
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: primary.webContents,
    });
    const stopped = vi.fn();
    bridge.on("error", (error) => {
      if (error instanceof ReceiverStoppedError) {
        stopped(error);
        return;
      }
      throw error;
    });
    bridge.start();
    const push = capturedCallback();

    const rejections = captureUnhandledRejections();
    try {
      for (const index of Array.from({ length: 10 }, (_, i) => i)) {
        push(makeFrame(index + 1));
        await flushPromises();
        sendAt(sendsTo(primary), index).reject(new Error(`send failed ${index}`));
        await flushPromises();
      }
      await nextMacrotask();
    } finally {
      rejections.restore();
    }

    // The triggering error still surfaces; the stop notice is not lost (#172).
    expect(stopped).toHaveBeenCalledOnce();
    expect(rejections.reasons).toHaveLength(10);
    expect(rejections.reasons.every((r) => r instanceof TextureDeliveryError)).toBe(true);
    expect(unsubscribeCount()).toBe(1);
    bridge.dispose();
  });

  it("reports a forward's recovery to onStatus when the 'fps' listener throws", async () => {
    vi.setSystemTime(0);
    const forward = makeTarget();
    const statuses = vi.fn();
    const bridge = createSharedTextureReceiver({ senderName: "test", mode: "push" });
    const listenerError = new Error("fps listener failed");
    bridge.on("fps", () => {
      throw listenerError;
    });
    bridge.forwardFrames(forward.webContents, { onStatus: statuses });
    bridge.start();
    const push = capturedCallback();

    push(makeFrame(0x1));
    await flushPromises();
    sendAt(sendsTo(forward), 0).reject(new Error("send failed"));
    await flushPromises();
    expect(statuses).toHaveBeenLastCalledWith(expect.objectContaining({ reason: "send-failed" }));

    vi.setSystemTime(1000);
    push(makeFrame(0x2));
    await flushPromises();
    const reasons = await settleWithRejections(() => {
      sendAt(sendsTo(forward), 1).resolve();
    });

    expect(reasons).toEqual([listenerError]);
    expect(statuses).toHaveBeenLastCalledWith({ ok: true });
    bridge.dispose();
  });

  it("skips a target with no main frame instead of failing", async () => {
    const errors = vi.fn();
    const statuses = vi.fn();
    const bridge = createSharedTextureReceiver({ senderName: "test", mode: "push" });
    bridge.on("error", errors);
    bridge.forwardFrames(makeFramelessTarget(), { onStatus: statuses });
    bridge.start();
    capturedCallback()(makeFrame(0x1));
    await flushPromises();

    expect(mockSendSharedTexture).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    expect(statuses).toHaveBeenCalledWith({ ok: false, reason: "target-destroyed" });
    expect(importedAt(0).release).toHaveBeenCalledTimes(1);
    bridge.dispose();
  });

  // -- poll backpressure --------------------------------------------------------

  it("keeps polling for an idle target while another target is still sending", async () => {
    const slow = makeTarget();
    const fast = makeTarget();
    autoResolveFrames.add(fast.mainFrame);
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "poll",
      pollIntervalMs: 10,
      target: slow.webContents,
    });
    bridge.forwardFrames(fast.webContents);
    bridge.start();

    mockReceiver.receiveSharedTexture.mockReturnValueOnce(makeFrame(0x1));
    await vi.advanceTimersByTimeAsync(10);
    mockReceiver.receiveSharedTexture.mockReturnValueOnce(makeFrame(0x2));
    await vi.advanceTimersByTimeAsync(10);

    expect(sendsTo(slow)).toHaveLength(1);
    expect(sendsTo(fast)).toHaveLength(2);
    bridge.dispose();
  });

  it("does not poll while every target is still sending", async () => {
    const target = makeTarget();
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "poll",
      pollIntervalMs: 10,
      target: target.webContents,
    });
    bridge.start();

    mockReceiver.receiveSharedTexture.mockReturnValueOnce(makeFrame(0x1));
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(30);

    expect(mockReceiver.receiveSharedTexture).toHaveBeenCalledTimes(1);
    bridge.dispose();
  });

  // -- dispose --------------------------------------------------------------------

  it("emits nothing for a send that settles after dispose()", async () => {
    const target = makeTarget();
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: target.webContents,
    });
    bridge.start();
    await vi.advanceTimersByTimeAsync(1500);
    capturedCallback()(makeFrame(0x1));
    await flushPromises();
    bridge.dispose();

    const fps = vi.fn();
    bridge.on("fps", fps);
    sendAt(sendsTo(target), 0).resolve();
    await flushPromises();

    expect(fps).not.toHaveBeenCalled();
    expect(importedAt(0).release).toHaveBeenCalledTimes(1);
  });

  it("drops every listener on dispose()", () => {
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "poll",
      target: makeTarget().webContents,
    });
    bridge.on("fps", vi.fn());
    bridge.on("error", vi.fn());
    bridge.dispose();

    const emitter: unknown = bridge;
    if (!(emitter instanceof EventEmitter)) throw new Error("bridge is not an EventEmitter");
    expect(emitter.eventNames()).toEqual([]);
  });

  // -- options and error causes -------------------------------------------------

  it("sends to the primary target with no extra args by default", async () => {
    const target = makeTarget();
    autoResolveFrames.add(target.mainFrame);
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: target.webContents,
    });
    bridge.start();
    capturedCallback()(makeFrame(0x1));
    await flushPromises();

    expect(sendAt(sendsTo(target), 0).args).toEqual([]);
    bridge.dispose();
  });

  it("names the option in the pollIntervalMs error", () => {
    expect(() => createSharedTextureReceiver({ senderName: "test", pollIntervalMs: 0 })).toThrow(
      "pollIntervalMs must be a positive finite number",
    );
    expect(mockReceiver.construct).not.toHaveBeenCalled();
  });

  it("constructs the native receiver with the sender identity once the options are valid", () => {
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      appName: "app",
      serverUuid: "uuid",
      mode: "poll",
    });

    expect(mockReceiver.construct).toHaveBeenCalledTimes(1);
    expect(mockReceiver.construct).toHaveBeenCalledWith("test", "app", "uuid");
    bridge.dispose();
  });

  it("rejects a mode outside push / poll at construction", () => {
    // Plain JS callers (or a cast) can pass any string; start() must not be
    // the first place that notices.
    const create = () =>
      createSharedTextureReceiver({ senderName: "test", mode: "pull" as never, flipY: true });

    expect(create).toThrow(TypeError);
    expect(create).toThrow('mode must be "push" or "poll", got "pull"');
    expect(mockReceiver.construct).not.toHaveBeenCalled();
    expect(mockReceiver.setFlipY).not.toHaveBeenCalled();
  });

  it("keeps the native receive error as the FrameReceiveError cause", async () => {
    const cause = new Error("receive failed");
    mockReceiver.receiveSharedTexture.mockImplementationOnce(() => {
      throw cause;
    });
    const errors = vi.fn();
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "poll",
      pollIntervalMs: 10,
      target: makeTarget().webContents,
    });
    bridge.on("error", errors);
    bridge.start();
    await vi.advanceTimersByTimeAsync(10);

    const [error] = errors.mock.calls[0] ?? [];
    expect(error).toBeInstanceOf(FrameReceiveError);
    expect(error).toHaveProperty("cause", cause);
    bridge.dispose();
  });

  it("keeps the subscription error as the FrameReceiveError cause", () => {
    const cause = new Error("no push support");
    mockReceiver.onSharedTexture.mockImplementationOnce(() => {
      throw cause;
    });
    const errors = vi.fn();
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: makeTarget().webContents,
    });
    bridge.on("error", errors);
    bridge.start();

    const [error] = errors.mock.calls[0] ?? [];
    expect(error).toBeInstanceOf(FrameReceiveError);
    expect(error).toHaveProperty("cause", cause);
    bridge.dispose();
  });

  it("keeps the import error as the TextureImportError cause", async () => {
    const cause = new Error("import failed");
    mockImportSharedTexture.mockImplementationOnce(() => {
      throw cause;
    });
    const errors = vi.fn();
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: makeTarget().webContents,
    });
    bridge.on("error", errors);
    bridge.start();
    capturedCallback()(makeFrame(0x1));
    await flushPromises();

    const [error] = errors.mock.calls[0] ?? [];
    expect(error).toBeInstanceOf(TextureImportError);
    expect(error).toHaveProperty("cause", cause);
    bridge.dispose();
  });

  it("keeps the send rejection as the TextureDeliveryError cause", async () => {
    const target = makeTarget();
    const errors = vi.fn();
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: target.webContents,
    });
    bridge.on("error", errors);
    bridge.start();
    capturedCallback()(makeFrame(0x1));
    await flushPromises();
    const cause = new Error("send failed");
    sendAt(sendsTo(target), 0).reject(cause);
    await flushPromises();

    const [error] = errors.mock.calls[0] ?? [];
    expect(error).toBeInstanceOf(TextureDeliveryError);
    expect(error).toHaveProperty("cause", cause);
    bridge.dispose();
  });
});

describe("SharedTextureReceiverBridge native push rejections (#220)", () => {
  beforeEach(() => {
    setPlatform("darwin");
    vi.useFakeTimers();
    vi.clearAllMocks();
    importedTextures.length = 0;
    sendCalls.length = 0;
    autoResolveFrames.clear();
    mockImportSharedTexture.mockImplementation(mintImported);
    mockReceiver.receiveSharedTexture.mockReturnValue(null);
    mockReceiver.onSharedTexture.mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    setPlatform(originalPlatform);
  });

  const startPushBridge = (target: TargetStub) => {
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: target.webContents,
    });
    return bridge;
  };

  it("subscribes with an onError callback next to the frame callback", () => {
    const bridge = startPushBridge(makeTarget());
    bridge.on("error", () => undefined);
    bridge.start();

    expect(capturedOnError()).toBeTypeOf("function");
    bridge.dispose();
  });

  it("surfaces a native rejection on 'error' as a FrameReceiveError caused by the native error", async () => {
    const bridge = startPushBridge(makeTarget());
    const errors = vi.fn();
    bridge.on("error", errors);
    bridge.start();
    const rejection = nativeRejection("COPY_FAILED");

    capturedOnError()(rejection);
    await flushPromises();

    expect(errors).toHaveBeenCalledTimes(1);
    const [error] = errors.mock.calls[0] ?? [];
    expect(error).toBeInstanceOf(FrameReceiveError);
    expect(error).toMatchObject({ message: rejection.message, cause: rejection });
    bridge.dispose();
  });

  it("counts rejections toward the circuit breaker like poll receive errors", async () => {
    const bridge = startPushBridge(makeTarget());
    const errors = vi.fn();
    bridge.on("error", errors);
    bridge.start();

    for (const _ of Array.from({ length: 10 })) capturedOnError()(nativeRejection("COPY_FAILED"));
    await flushPromises();

    expect(errors.mock.calls.filter(([e]) => e instanceof FrameReceiveError)).toHaveLength(10);
    expect(errors.mock.calls.filter(([e]) => e instanceof ReceiverStoppedError)).toHaveLength(1);
    expect(unsubscribeCount()).toBe(1);
    bridge.dispose();
  });

  it("a delivered frame resets the breaker count between rejections", async () => {
    const primary = makeTarget();
    autoResolveFrames.add(primary.mainFrame);
    const bridge = startPushBridge(primary);
    const errors = vi.fn();
    bridge.on("error", errors);
    bridge.start();
    const onError = capturedOnError();

    for (const _ of Array.from({ length: 9 })) onError(nativeRejection("COPY_FAILED"));
    capturedCallback()(makeFrame(0x1));
    await flushPromises();
    for (const _ of Array.from({ length: 9 })) onError(nativeRejection("COPY_FAILED"));
    await flushPromises();

    expect(errors.mock.calls.filter(([e]) => e instanceof ReceiverStoppedError)).toHaveLength(0);
    expect(unsubscribeCount()).toBe(0);
    bridge.dispose();
  });

  it("ignores a rejection that arrives after stop()", async () => {
    const bridge = startPushBridge(makeTarget());
    const errors = vi.fn();
    bridge.on("error", errors);
    bridge.start();
    const onError = capturedOnError();
    bridge.stop();

    onError(nativeRejection("COPY_FAILED"));
    await flushPromises();

    expect(errors).not.toHaveBeenCalled();
    bridge.dispose();
  });

  it("ignores a rejection that arrives after dispose()", async () => {
    const bridge = startPushBridge(makeTarget());
    const errors = vi.fn();
    bridge.on("error", errors);
    bridge.start();
    const onError = capturedOnError();
    bridge.dispose();

    onError(nativeRejection("COPY_FAILED"));
    await flushPromises();

    expect(errors).not.toHaveBeenCalled();
  });

  it("never throws into the native callback: with no 'error' listener the rejection is unhandled", async () => {
    const bridge = startPushBridge(makeTarget());
    bridge.start();
    const onError = capturedOnError();
    const rejections = captureUnhandledRejections();

    try {
      expect(() => onError(nativeRejection("COPY_FAILED"))).not.toThrow();
      await flushPromises();
      await nextMacrotask();
    } finally {
      rejections.restore();
    }

    expect(rejections.reasons).toHaveLength(1);
    expect(rejections.reasons[0]).toBeInstanceOf(FrameReceiveError);
    bridge.dispose();
  });
});

describe("SharedTextureReceiverBridge edges out of a stopped breaker (#255)", () => {
  beforeEach(() => {
    setPlatform("darwin");
    vi.useFakeTimers();
    vi.clearAllMocks();
    importedTextures.length = 0;
    sendCalls.length = 0;
    autoResolveFrames.clear();
    mockImportSharedTexture.mockImplementation(mintImported);
    mockReceiver.receiveSharedTexture.mockReturnValue(null);
    mockReceiver.onSharedTexture.mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    setPlatform(originalPlatform);
  });

  type Started = {
    readonly primary: TargetStub;
    readonly forward: TargetStub;
    readonly errors: ReturnType<typeof vi.fn>;
    readonly bridge: ReturnType<typeof createSharedTextureReceiver>;
  };

  /** A pushing receiver with one frame in flight to the primary and to a forward. */
  const startWithSendsInFlight = async (): Promise<Started> => {
    const primary = makeTarget();
    const forward = makeTarget();
    const bridge = createSharedTextureReceiver({
      senderName: "test",
      mode: "push",
      target: primary.webContents,
    });
    const errors = vi.fn();
    bridge.on("error", errors);
    bridge.forwardFrames(forward.webContents);
    bridge.start();
    capturedCallback()(makeFrame(0x1));
    await flushPromises();
    return { primary, forward, errors, bridge };
  };

  const rejectPushes = async (count: number): Promise<void> => {
    const onError = capturedOnError();
    for (const _ of Array.from({ length: count })) onError(nativeRejection("COPY_FAILED"));
    await flushPromises();
  };

  const stopNotices = (errors: ReturnType<typeof vi.fn>): number =>
    errors.mock.calls.filter(([e]) => e instanceof ReceiverStoppedError).length;

  it("(i) a stop() after the trip keeps it tripped: a late primary failure is reported, not announced as a stop (#287)", async () => {
    const { primary, errors, bridge } = await startWithSendsInFlight();
    await rejectPushes(10);
    expect(stopNotices(errors)).toBe(1);

    bridge.stop();
    sendAt(sendsTo(primary), 0).reject(new Error("late send failure"));
    await flushPromises();

    expect(errors.mock.calls.at(-1)?.[0]).toBeInstanceOf(TextureDeliveryError);
    expect(stopNotices(errors)).toBe(1);
    bridge.dispose();
  });

  it("#287: after a breaker trip, a late primary failure does not announce a second stop", async () => {
    const { primary, errors, bridge } = await startWithSendsInFlight();
    await rejectPushes(10);
    expect(stopNotices(errors)).toBe(1);

    sendAt(sendsTo(primary), 0).reject(new Error("late send failure"));
    await flushPromises();

    expect(errors.mock.calls.at(-1)?.[0]).toBeInstanceOf(TextureDeliveryError);
    expect(stopNotices(errors)).toBe(1);
    bridge.dispose();
  });

  it("(ii) a send in flight at the trip that lands resets the count: a later late failure does not announce", async () => {
    const { primary, forward, errors, bridge } = await startWithSendsInFlight();
    await rejectPushes(10);

    sendAt(sendsTo(forward), 0).resolve();
    await flushPromises();
    sendAt(sendsTo(primary), 0).reject(new Error("late send failure"));
    await flushPromises();

    expect(errors.mock.calls.at(-1)?.[0]).toBeInstanceOf(TextureDeliveryError);
    expect(stopNotices(errors)).toBe(1);
    bridge.dispose();
  });

  it("(iii) #287: a late primary failure on a receiver stopped one failure short is reported, not counted", async () => {
    const { primary, errors, bridge } = await startWithSendsInFlight();
    await rejectPushes(9);
    bridge.stop();
    expect(stopNotices(errors)).toBe(0);

    sendAt(sendsTo(primary), 0).reject(new Error("late send failure"));
    await flushPromises();

    expect(errors.mock.calls.at(-1)?.[0]).toBeInstanceOf(TextureDeliveryError);
    expect(stopNotices(errors)).toBe(0);
    expect(unsubscribeCount()).toBe(1);
    bridge.dispose();
  });
});
