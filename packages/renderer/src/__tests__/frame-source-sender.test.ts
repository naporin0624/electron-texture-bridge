import { EventEmitter } from "events";
import { describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import type { WebContents } from "electron";

// sender.ts binds the real createSharedTextureReceiver / listSenders for
// createSenderFrameSource; stub their modules so importing it stays
// Electron- and addon-free. The tests drive createSenderFrameSourceWith.
vi.mock("electron", () => ({ sharedTexture: {} }));
vi.mock("@napolab/texture-bridge-core", () => ({
  TextureReceiver: class {},
  closeNativeHandle: vi.fn(),
  listSenders: vi.fn(() => []),
}));

import { FrameSourceDisposedError, ReceiverStoppedError } from "../errors";
import { createSenderFrameSourceWith } from "../frame-source/sender";
import type { SenderFrameSourceDeps } from "../frame-source/sender";
import type { SharedTextureReceiverOptions } from "../shared-texture-receiver";
import type { ForwardStatus, FrameForward, FrameForwardOptions } from "../types";

const targetStub: unknown = {};
const target = targetStub as WebContents;

type FakeForward = FrameForward & { readonly dispose: Mock<() => void> };

type FakeReceiver = {
  readonly options: SharedTextureReceiverOptions;
  readonly emitter: EventEmitter;
  readonly forwards: FakeForward[];
  readonly forwardOptions: (FrameForwardOptions | undefined)[];
  readonly start: Mock<() => void>;
  readonly dispose: Mock<() => void>;
};

type Harness = {
  readonly deps: SenderFrameSourceDeps;
  readonly receivers: FakeReceiver[];
  /** "forward" / "start" in call order, across every receiver */
  readonly calls: string[];
  /** The next `forwardFrames` call (on any receiver) throws `error` */
  readonly failNextForward: (error: Error) => void;
};

const createHarness = (senders: SenderFrameSourceDeps["listSenders"] = () => []): Harness => {
  const receivers: FakeReceiver[] = [];
  const calls: string[] = [];
  const forwardFailures: Error[] = [];
  const createReceiver = (options: SharedTextureReceiverOptions) => {
    const emitter = new EventEmitter();
    const fake: FakeReceiver = {
      options,
      emitter,
      forwards: [],
      forwardOptions: [],
      start: vi.fn<() => void>(() => {
        calls.push("start");
      }),
      dispose: vi.fn(),
    };
    receivers.push(fake);
    const bridge: unknown = Object.assign(emitter, {
      start: fake.start,
      dispose: fake.dispose,
      forwardFrames: (_target: WebContents, forwardOptions?: FrameForwardOptions) => {
        const failure = forwardFailures.shift();
        if (failure) throw failure;
        calls.push("forward");
        const forward: FakeForward = { dispose: vi.fn(), active: true };
        fake.forwards.push(forward);
        fake.forwardOptions.push(forwardOptions);
        return forward;
      },
    });
    return bridge as ReturnType<SenderFrameSourceDeps["createReceiver"]>;
  };
  return {
    deps: { listSenders: senders, createReceiver },
    receivers,
    calls,
    failNextForward: (error) => {
      forwardFailures.push(error);
    },
  };
};

describe("createSenderFrameSourceWith", () => {
  it("is exported from the package entry point", async () => {
    const entry = await import("../index");
    expect(entry.createSenderFrameSourceWith).toBe(createSenderFrameSourceWith);
  });

  it("declares the sender: prefix and group", () => {
    const plugin = createSenderFrameSourceWith(createHarness().deps);
    expect(plugin.prefix).toBe("sender:");
    expect(plugin.group).toBe("sender");
  });

  it("labels senders with their app name when present", () => {
    const harness = createHarness(() => [
      { name: "Resolume", appName: "Arena" },
      { name: "Grid-Demo-1" },
    ]);
    const plugin = createSenderFrameSourceWith(harness.deps);
    expect(plugin.list()).toEqual([
      { id: "Resolume", label: "Resolume (Arena)" },
      { id: "Grid-Demo-1", label: "Grid-Demo-1" },
    ]);
  });

  it("builds the receiver with the sender name, flipY and poll interval", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps, { pollIntervalMs: 4 });
    plugin.connect("Resolume", target, { flipY: true });
    expect(harness.receivers[0]?.options).toEqual({
      senderName: "Resolume",
      pollIntervalMs: 4,
      flipY: true,
    });
  });

  it("defaults pollIntervalMs to 8 and leaves flipY to the receiver's platform default", () => {
    const harness = createHarness();
    createSenderFrameSourceWith(harness.deps).connect("Resolume", target, {});
    expect(harness.receivers[0]?.options).toStrictEqual({
      senderName: "Resolume",
      pollIntervalMs: 8,
    });
    expect(harness.receivers[0]?.options).not.toHaveProperty("flipY");
  });

  it("passes an explicit flipY: false to the receiver", () => {
    const harness = createHarness();
    createSenderFrameSourceWith(harness.deps).connect("Resolume", target, { flipY: false });
    expect(harness.receivers[0]?.options).toStrictEqual({
      senderName: "Resolume",
      pollIntervalMs: 8,
      flipY: false,
    });
  });

  it("shares one receiver between connections with the same sender and flipY", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    plugin.connect("Resolume", target, { extraArgs: [0], flipY: true });
    plugin.connect("Resolume", target, { extraArgs: [1], flipY: true });
    plugin.connect("Resolume", target, { extraArgs: [2] });
    plugin.connect("Resolume", target, { extraArgs: [3] });

    expect(harness.receivers).toHaveLength(2);
    expect(harness.receivers[0]?.forwardOptions.map((o) => o?.extraArgs)).toEqual([[0], [1]]);
    expect(harness.receivers[1]?.forwardOptions.map((o) => o?.extraArgs)).toEqual([[2], [3]]);
  });

  it("uses a separate receiver for explicit true, explicit false and unspecified flipY", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    plugin.connect("Resolume", target, { flipY: false });
    plugin.connect("Resolume", target, { flipY: true });
    plugin.connect("Resolume", target, {});
    expect(harness.receivers).toHaveLength(3);
    expect(harness.receivers.map((r) => r.options.flipY)).toEqual([false, true, undefined]);
  });

  it("starts the receiver only after the first forward is attached", () => {
    const harness = createHarness();
    createSenderFrameSourceWith(harness.deps).connect("Resolume", target, {});
    expect(harness.calls).toEqual(["forward", "start"]);
  });

  it("starts each receiver exactly once per lifetime", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    const a = plugin.connect("Resolume", target, {});
    const b = plugin.connect("Resolume", target, {});
    plugin.connect("Resolume", target, {});
    expect(harness.receivers[0]?.start).toHaveBeenCalledOnce();

    a.dispose();
    b.dispose();
    expect(harness.receivers[0]?.start).toHaveBeenCalledOnce();
  });

  it("starts a re-created receiver again", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    plugin.connect("Resolume", target, {}).dispose();
    plugin.connect("Resolume", target, {});
    expect(harness.receivers.map((r) => r.start.mock.calls.length)).toEqual([1, 1]);
  });

  it("does not deliver to a connection disposed by an earlier callback of the same event", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    const late = { onFps: vi.fn(), onError: vi.fn() };
    const handles: FrameForward[] = [];
    plugin.connect("Resolume", target, {
      onFps: () => handles[0]?.dispose(),
      onError: () => handles[0]?.dispose(),
    });
    handles.push(plugin.connect("Resolume", target, late));

    harness.receivers[0]?.emitter.emit("fps", 60);
    harness.receivers[0]?.emitter.emit("error", new Error("late"));

    expect(late.onFps).not.toHaveBeenCalled();
    expect(late.onError).not.toHaveBeenCalled();
  });

  it("keeps one receiver per key when the receiver factory re-enters connect for the same key (#292)", () => {
    const harness = createHarness();
    const handles: FrameForward[] = [];
    const reentrant: SenderFrameSourceDeps = {
      listSenders: harness.deps.listSenders,
      createReceiver: (options) => {
        const bridge = harness.deps.createReceiver(options);
        if (harness.receivers.length === 1) handles.push(plugin.connect("Resolume", target, {}));
        return bridge;
      },
    };
    const plugin = createSenderFrameSourceWith(reentrant);
    const outer = plugin.connect("Resolume", target, {});
    const [first, second] = harness.receivers;

    // The inner connect registered the second receiver first; the outer
    // registration finds it and releases its own, unused receiver.
    expect(harness.receivers).toHaveLength(2);
    expect(first?.dispose).toHaveBeenCalledOnce();
    expect(first?.forwards).toHaveLength(0);
    expect(second?.forwards).toHaveLength(2);
    expect(second?.dispose).not.toHaveBeenCalled();

    plugin.dispose?.();
    expect(second?.dispose).toHaveBeenCalledOnce();
    expect(outer.active).toBe(false);
    expect(handles[0]?.active).toBe(false);
  });

  it("returns handles that are inactive after plugin dispose", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    const forward = plugin.connect("Resolume", target, {});
    plugin.dispose?.();
    expect(forward.active).toBe(false);
  });

  it("passes onStatus to the receiver's forward", () => {
    const harness = createHarness();
    const onStatus = vi.fn<(status: ForwardStatus) => void>();
    createSenderFrameSourceWith(harness.deps).connect("Resolume", target, { onStatus });
    harness.receivers[0]?.forwardOptions[0]?.onStatus?.({ ok: true });
    expect(onStatus).toHaveBeenCalledWith({ ok: true });
  });

  it("delivers fps and errors to every attached connection", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    const first = { onFps: vi.fn(), onError: vi.fn() };
    const second = { onFps: vi.fn(), onError: vi.fn() };
    plugin.connect("Resolume", target, first);
    const detached = plugin.connect("Resolume", target, second);
    const emitter = harness.receivers[0]?.emitter;

    emitter?.emit("fps", 59.9);
    const failure = new Error("receive failed");
    emitter?.emit("error", failure);
    detached.dispose();
    emitter?.emit("fps", 30);

    expect(first.onFps.mock.calls).toEqual([[59.9], [30]]);
    expect(second.onFps.mock.calls).toEqual([[59.9]]);
    expect(first.onError).toHaveBeenCalledWith(failure);
    expect(second.onError).toHaveBeenCalledWith(failure);
  });

  it("disposes only the connection's forward, and the receiver with the last one", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    const a = plugin.connect("Resolume", target, {});
    const b = plugin.connect("Resolume", target, {});
    const receiver = harness.receivers[0];

    a.dispose();
    expect(receiver?.forwards[0]?.dispose).toHaveBeenCalledOnce();
    expect(receiver?.forwards[1]?.dispose).not.toHaveBeenCalled();
    expect(receiver?.dispose).not.toHaveBeenCalled();

    b.dispose();
    expect(receiver?.dispose).toHaveBeenCalledOnce();

    plugin.connect("Resolume", target, {});
    expect(harness.receivers).toHaveLength(2);
  });

  it("makes connection dispose idempotent", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    const a = plugin.connect("Resolume", target, {});
    plugin.connect("Resolume", target, {});

    a.dispose();
    a.dispose();

    expect(harness.receivers[0]?.forwards[0]?.dispose).toHaveBeenCalledOnce();
    expect(harness.receivers[0]?.dispose).not.toHaveBeenCalled();
  });

  it("reports active from the inner forward until disposed", () => {
    const harness = createHarness();
    const forward = createSenderFrameSourceWith(harness.deps).connect("Resolume", target, {});
    expect(forward.active).toBe(true);
    forward.dispose();
    expect(forward.active).toBe(false);
  });

  it("disposes every receiver on plugin dispose", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    plugin.connect("A", target, {});
    plugin.connect("B", target, {});

    plugin.dispose?.();
    plugin.dispose?.();

    expect(harness.receivers.map((r) => r.dispose.mock.calls.length)).toEqual([1, 1]);
  });

  it("refuses connect after plugin dispose and builds no receiver", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    plugin.connect("Resolume", target, {});
    plugin.dispose?.();

    expect(() => plugin.connect("Resolume", target, {})).toThrow(FrameSourceDisposedError);
    expect(() => plugin.connect("Other", target, {})).toThrow(
      'frame source plugin has been disposed; cannot connect "sender:Other"',
    );
    expect(harness.receivers).toHaveLength(1);
    expect(harness.calls).toEqual(["forward", "start"]);
  });

  it("refuses connect after dispose even when nothing was ever connected", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    plugin.dispose?.();

    expect(() => plugin.connect("Resolume", target, {})).toThrow(FrameSourceDisposedError);
    expect(harness.receivers).toHaveLength(0);
  });

  it("keeps a stale connection's dispose harmless after plugin dispose", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    const stale = plugin.connect("Resolume", target, {});
    plugin.dispose?.();

    stale.dispose();

    expect(harness.receivers[0]?.dispose).toHaveBeenCalledOnce();
    expect(harness.receivers[0]?.forwards[0]?.dispose).toHaveBeenCalledOnce();
  });

  it("refuses a connect made while the plugin disposes, and still releases everything", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    plugin.connect("A", target, {});
    plugin.connect("B", target, {});
    const refused: unknown[] = [];
    harness.receivers[0]?.forwards[0]?.dispose.mockImplementation(() => {
      try {
        plugin.connect("A", target, {});
      } catch (error) {
        refused.push(error);
      }
    });

    plugin.dispose?.();

    expect(refused).toHaveLength(1);
    expect(refused[0]).toBeInstanceOf(FrameSourceDisposedError);
    expect(harness.receivers).toHaveLength(2);
    expect(harness.receivers.map((r) => r.dispose.mock.calls.length)).toEqual([1, 1]);
  });

  it("disposes and forgets the receiver when its first forwardFrames throws", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    const failure = new Error("forwardFrames failed");
    harness.failNextForward(failure);

    expect(() => plugin.connect("Resolume", target, {})).toThrow(failure);
    expect(harness.receivers[0]?.dispose).toHaveBeenCalledOnce();
    expect(harness.receivers[0]?.start).not.toHaveBeenCalled();

    const onFps = vi.fn();
    const survivor = plugin.connect("Resolume", target, { onFps });
    harness.receivers[1]?.emitter.emit("fps", 60);

    expect(harness.receivers).toHaveLength(2);
    expect(harness.calls).toEqual(["forward", "start"]);
    expect(onFps).toHaveBeenCalledWith(60);
    survivor.dispose();
    expect(harness.receivers[1]?.dispose).toHaveBeenCalledOnce();
  });

  it("restarts a receiver that stopped itself when a connection reconnects", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    const first = { onFps: vi.fn(), onError: vi.fn() };
    const second = { onFps: vi.fn(), onError: vi.fn() };
    plugin.connect("Resolume", target, first);
    const leaving = plugin.connect("Resolume", target, second);
    const receiver = harness.receivers[0];
    const stopped = new ReceiverStoppedError(10);

    receiver?.emitter.emit("error", stopped);
    leaving.dispose();
    const reconnected = { onFps: vi.fn() };
    plugin.connect("Resolume", target, reconnected);
    receiver?.emitter.emit("fps", 60);

    expect(first.onError).toHaveBeenCalledWith(stopped);
    expect(second.onError).toHaveBeenCalledWith(stopped);
    expect(harness.receivers).toHaveLength(1);
    expect(receiver?.start).toHaveBeenCalledTimes(2);
    expect(harness.calls).toEqual(["forward", "start", "forward", "forward", "start"]);
    expect(reconnected.onFps).toHaveBeenCalledWith(60);
    expect(first.onFps).toHaveBeenCalledWith(60);
  });

  // #176: the first onError of the stop broadcast re-enters connect() for the
  // same key while the breaker's emit is still on the stack.
  it("restarts the receiver when an onError reconnects to the same key during the stop broadcast", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    const reconnected = { onFps: vi.fn() };
    const reconnects: FrameForward[] = [];
    const first = {
      onFps: vi.fn(),
      onError: (error: Error) => {
        if (!(error instanceof ReceiverStoppedError) || reconnects.length > 0) return;
        reconnects.push(plugin.connect("Resolume", target, reconnected));
      },
    };
    const second = { onFps: vi.fn(), onError: vi.fn() };
    plugin.connect("Resolume", target, first);
    plugin.connect("Resolume", target, second);
    const receiver = harness.receivers[0];
    const stopped = new ReceiverStoppedError(10);

    receiver?.emitter.emit("error", stopped);
    receiver?.emitter.emit("fps", 60);

    expect(harness.receivers).toHaveLength(1);
    expect(receiver?.start).toHaveBeenCalledTimes(2);
    expect(harness.calls).toEqual(["forward", "start", "forward", "forward", "start"]);
    expect(reconnects[0]?.active).toBe(true);
    expect(second.onError).toHaveBeenCalledWith(stopped);
    expect(reconnected.onFps).toHaveBeenCalledWith(60);
    expect(first.onFps).toHaveBeenCalledWith(60);
    expect(second.onFps).toHaveBeenCalledWith(60);
  });

  it("does not start a running receiver again on an error that is not a stop", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    plugin.connect("Resolume", target, {});
    harness.receivers[0]?.emitter.emit("error", new Error("receive failed"));
    plugin.connect("Resolume", target, {});
    expect(harness.receivers[0]?.start).toHaveBeenCalledOnce();
  });

  it("disposes a stopped receiver with its last connection", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    const only = plugin.connect("Resolume", target, {});
    harness.receivers[0]?.emitter.emit("error", new ReceiverStoppedError(10));

    only.dispose();

    expect(harness.receivers[0]?.dispose).toHaveBeenCalledOnce();
    plugin.connect("Resolume", target, {});
    expect(harness.receivers).toHaveLength(2);
  });

  it("keeps delivering to other connections when one fps / error callback throws", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("callback threw");
    plugin.connect("Resolume", target, {
      onFps: () => {
        throw boom;
      },
      onError: () => {
        throw boom;
      },
    });
    const survivor = { onFps: vi.fn(), onError: vi.fn() };
    plugin.connect("Resolume", target, survivor);
    const failure = new Error("receive failed");

    expect(() => harness.receivers[0]?.emitter.emit("fps", 60)).not.toThrow();
    expect(() => harness.receivers[0]?.emitter.emit("error", failure)).not.toThrow();

    expect(survivor.onFps).toHaveBeenCalledWith(60);
    expect(survivor.onError).toHaveBeenCalledWith(failure);
    expect(logged.mock.calls).toEqual([
      ["[texture-bridge] frame source onFps threw:", boom],
      ["[texture-bridge] frame source onError threw:", boom],
    ]);
    logged.mockRestore();
  });

  it("keeps the receiver's connections when a joining forwardFrames throws", () => {
    const harness = createHarness();
    const plugin = createSenderFrameSourceWith(harness.deps);
    const onFps = vi.fn();
    const first = plugin.connect("Resolume", target, { onFps });
    harness.failNextForward(new Error("forwardFrames failed"));

    expect(() => plugin.connect("Resolume", target, {})).toThrow("forwardFrames failed");
    expect(() => harness.receivers[0]?.emitter.emit("fps", 30)).not.toThrow();
    expect(onFps).toHaveBeenCalledWith(30);
    first.dispose();
    expect(harness.receivers[0]?.dispose).toHaveBeenCalledOnce();
  });
});
