import { EventEmitter } from "events";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const mockReceiver = {
  hasNewFrame: vi.fn().mockReturnValue(false),
  receiveFrame: vi.fn().mockReturnValue(null),
  isConnected: vi.fn().mockReturnValue(true),
  getWidth: vi.fn().mockReturnValue(1920),
  getHeight: vi.fn().mockReturnValue(1080),
  stop: vi.fn(),
  platform: vi.fn().mockReturnValue("mock"),
};

vi.mock("@napolab/texture-bridge-core", () => ({
  TextureReceiver: class MockTextureReceiver {
    hasNewFrame = mockReceiver.hasNewFrame;
    receiveFrame = mockReceiver.receiveFrame;
    isConnected = mockReceiver.isConnected;
    getWidth = mockReceiver.getWidth;
    getHeight = mockReceiver.getHeight;
    stop = mockReceiver.stop;
    platform = mockReceiver.platform;
  },
  listSenders: vi.fn().mockReturnValue([]),
}));

import { createTextureReceiver } from "../receiver";

describe("TextureReceiverBridge", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mockReceiver.receiveFrame.mockReturnValue(null);
    mockReceiver.isConnected.mockReturnValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("createTextureReceiver returns a bridge object", () => {
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    expect(bridge).toBeDefined();
    expect(bridge.isDisposed).toBe(false);
    bridge.dispose();
  });

  it("start() begins polling for frames", () => {
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.start();

    vi.advanceTimersByTime(20);
    expect(mockReceiver.receiveFrame).toHaveBeenCalled();

    bridge.dispose();
  });

  it("emits 'frame' when a new frame is available", () => {
    const handler = vi.fn();
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.on("frame", handler);
    bridge.start();

    mockReceiver.receiveFrame.mockReturnValue({
      data: Buffer.from([1, 2, 3, 4]),
      width: 100,
      height: 100,
    });

    vi.advanceTimersByTime(20);

    expect(handler).toHaveBeenCalledWith({
      data: Buffer.from([1, 2, 3, 4]),
      width: 100,
      height: 100,
    });

    bridge.dispose();
  });

  it("emits 'fps' event periodically", () => {
    const handler = vi.fn();
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.on("fps", handler);
    bridge.start();

    // Simulate frames for > 1 second
    mockReceiver.receiveFrame.mockReturnValue({
      data: Buffer.from([0]),
      width: 1,
      height: 1,
    });

    // Advance 1100ms (at ~16ms interval, about 68 frames)
    vi.advanceTimersByTime(1100);

    expect(handler).toHaveBeenCalled();
    const fps = handler.mock.calls[0][0];
    expect(typeof fps).toBe("number");
    expect(fps).toBeGreaterThan(0);

    bridge.dispose();
  });

  it("turns a throwing 'frame' listener into an 'error' event", () => {
    const errors: Error[] = [];
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.on("error", (error) => errors.push(error));
    bridge.on("frame", () => {
      throw new Error("listener boom");
    });
    mockReceiver.receiveFrame.mockReturnValueOnce({
      data: Buffer.from([0]),
      width: 1,
      height: 1,
    });
    bridge.start();

    vi.advanceTimersByTime(20);

    expect(errors.map((error) => error.message)).toEqual(["listener boom"]);

    bridge.dispose();
  });

  it("reports a throw from the 'error' listener on a 'frame' failure as a second 'error'", () => {
    const seen: string[] = [];
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.on("frame", () => {
      throw new Error("L");
    });
    bridge.on("error", (error) => {
      seen.push(error.message);
      if (seen.length === 1) throw new Error("E1");
    });
    mockReceiver.receiveFrame.mockReturnValueOnce({ data: Buffer.from([0]), width: 1, height: 1 });
    bridge.start();

    expect(() => vi.advanceTimersByTime(16)).not.toThrow();
    expect(seen).toEqual(["L", "E1"]);

    bridge.dispose();
  });

  it("reports a throw from the 'error' listener on an 'fps' failure as a second 'error'", () => {
    const seen: string[] = [];
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.on("fps", () => {
      throw new Error("L");
    });
    bridge.on("error", (error) => {
      seen.push(error.message);
      if (seen.length === 1) throw new Error("E1");
    });
    mockReceiver.receiveFrame.mockReturnValue({ data: Buffer.from([0]), width: 1, height: 1 });
    bridge.start();

    expect(() => vi.advanceTimersByTime(1100)).not.toThrow();
    expect(seen.slice(0, 2)).toEqual(["L", "E1"]);

    bridge.dispose();
  });

  it("lets the second throw from the 'error' listener escape the poll", () => {
    const seen: string[] = [];
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.on("frame", () => {
      throw new Error("L");
    });
    bridge.on("error", (error) => {
      seen.push(error.message);
      throw new Error(`E${seen.length}`);
    });
    mockReceiver.receiveFrame.mockReturnValueOnce({ data: Buffer.from([0]), width: 1, height: 1 });
    bridge.start();

    expect(() => vi.advanceTimersByTime(16)).toThrow("E2");
    expect(seen).toEqual(["L", "E1"]);

    bridge.dispose();
  });

  it("dispose() stops the native receiver before emitting 'disposed'", () => {
    const order: string[] = [];
    mockReceiver.stop.mockImplementationOnce(() => order.push("receiver.stop"));
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.on("disposed", () => order.push("disposed"));

    bridge.dispose();

    expect(order).toEqual(["receiver.stop", "disposed"]);
  });

  it("dispose() stops polling and calls receiver.stop()", () => {
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.start();

    bridge.dispose();

    expect(mockReceiver.stop).toHaveBeenCalled();
    expect(bridge.isDisposed).toBe(true);

    // No more polling after dispose, and the interval itself is gone
    const callCount = mockReceiver.receiveFrame.mock.calls.length;
    vi.advanceTimersByTime(100);
    expect(mockReceiver.receiveFrame.mock.calls.length).toBe(callCount);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("dispose() is idempotent", () => {
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.dispose();
    bridge.dispose(); // should not throw
    expect(mockReceiver.stop).toHaveBeenCalledTimes(1);
  });

  it("stop() then start() does not emit bogus FPS from paused interval", () => {
    const fpsHandler = vi.fn();
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.on("fps", fpsHandler);

    mockReceiver.receiveFrame.mockReturnValue({
      data: Buffer.from([0]),
      width: 1,
      height: 1,
    });

    // Run for 500ms (accumulate some frames but not enough for FPS report)
    bridge.start();
    vi.advanceTimersByTime(500);

    // Pause for 5 seconds
    bridge.stop();
    vi.advanceTimersByTime(5000);

    // Restart — FPS counter should be reset, no bogus near-zero reading
    fpsHandler.mockClear();
    bridge.start();
    vi.advanceTimersByTime(1100);

    // FPS should reflect actual frame rate after restart, not near-zero
    expect(fpsHandler).toHaveBeenCalled();
    const fps = fpsHandler.mock.calls[0][0];
    // At 16ms polling, expect ~60 FPS, not near-zero from the 5s pause
    expect(fps).toBeGreaterThan(30);

    bridge.dispose();
  });

  it("dispose() emits 'disposed' event", () => {
    const handler = vi.fn();
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.on("disposed", handler);

    bridge.dispose();

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("start() is a no-op after dispose()", () => {
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.dispose();

    // start() after dispose should not begin polling
    bridge.start();
    mockReceiver.receiveFrame.mockReturnValue({ data: Buffer.from([0]), width: 1, height: 1 });
    vi.advanceTimersByTime(100);
    expect(mockReceiver.receiveFrame).not.toHaveBeenCalled();
  });

  it("emits 'error' when stopped receiver throws during poll", () => {
    const handler = vi.fn();
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.on("error", handler);
    bridge.start();

    // Simulate a stopped receiver that throws on receiveFrame
    mockReceiver.receiveFrame.mockImplementation(() => {
      throw new Error("TextureReceiver has been stopped");
    });

    vi.advanceTimersByTime(20);

    expect(handler).toHaveBeenCalled();
    expect(handler.mock.calls[0][0].message).toBe("TextureReceiver has been stopped");

    bridge.dispose();
  });

  it("[Symbol.dispose]() delegates to dispose()", () => {
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.start();

    bridge[Symbol.dispose]();

    expect(bridge.isDisposed).toBe(true);
    expect(mockReceiver.stop).toHaveBeenCalledTimes(1);
  });

  it("[Symbol.dispose]() followed by explicit dispose() is safe", () => {
    const bridge = createTextureReceiver({ senderName: "TestSender" });

    bridge[Symbol.dispose]();
    bridge.dispose(); // should not throw

    expect(mockReceiver.stop).toHaveBeenCalledTimes(1);
  });

  it("explicit dispose() followed by [Symbol.dispose]() is safe", () => {
    const bridge = createTextureReceiver({ senderName: "TestSender" });

    bridge.dispose();
    bridge[Symbol.dispose](); // should not throw

    expect(mockReceiver.stop).toHaveBeenCalledTimes(1);
  });

  it("emits 'frame' even when hasNewFrame returns false", () => {
    const handler = vi.fn();
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.on("frame", handler);
    bridge.start();

    // hasNewFrame returns false, but receiveFrame returns a valid frame
    mockReceiver.hasNewFrame.mockReturnValue(false);
    mockReceiver.receiveFrame.mockReturnValue({
      data: Buffer.from([10, 20, 30]),
      width: 64,
      height: 64,
    });

    vi.advanceTimersByTime(20);

    expect(handler).toHaveBeenCalledWith({
      data: Buffer.from([10, 20, 30]),
      width: 64,
      height: 64,
    });

    bridge.dispose();
  });

  it("does not emit 'frame' when receiveFrame returns null", () => {
    const handler = vi.fn();
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.on("frame", handler);
    bridge.start();

    mockReceiver.receiveFrame.mockReturnValue(null);

    vi.advanceTimersByTime(20);

    expect(handler).not.toHaveBeenCalled();

    bridge.dispose();
  });

  it("emits 'error' when receiveFrame throws", () => {
    const handler = vi.fn();
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.on("error", handler);
    bridge.start();

    mockReceiver.receiveFrame.mockImplementation(() => {
      throw new Error("GPU error");
    });

    vi.advanceTimersByTime(20);

    expect(handler).toHaveBeenCalled();
    expect(handler.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(handler.mock.calls[0][0].message).toBe("GPU error");

    bridge.dispose();
  });

  it("start() is idempotent: a second start() adds no second interval", () => {
    const bridge = createTextureReceiver({ senderName: "TestSender", pollIntervalMs: 10 });
    bridge.start();
    bridge.start();

    vi.advanceTimersByTime(30);

    expect(mockReceiver.receiveFrame).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(1);
    bridge.dispose();
  });

  it("stop() stops polling", () => {
    const bridge = createTextureReceiver({ senderName: "TestSender", pollIntervalMs: 10 });
    bridge.start();
    vi.advanceTimersByTime(10);
    bridge.stop();

    vi.advanceTimersByTime(100);

    expect(mockReceiver.receiveFrame).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    bridge.dispose();
  });

  it("dispose() drops every listener", () => {
    const bridge = createTextureReceiver({ senderName: "TestSender" });
    bridge.on("frame", vi.fn());
    bridge.on("error", vi.fn());

    bridge.dispose();

    const emitter: unknown = bridge;
    if (!(emitter instanceof EventEmitter)) throw new Error("bridge is not an EventEmitter");
    expect(emitter.eventNames()).toEqual([]);
  });
});
