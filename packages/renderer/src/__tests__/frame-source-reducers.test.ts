import { describe, expect, it, vi } from "vitest";
import type { WebContents } from "electron";

// shared-receiver.ts only imports types from shared-texture-receiver, but
// keep the module graph Electron- and addon-free like the other tests.
vi.mock("electron", () => ({ sharedTexture: {} }));

import { ReceiverStoppedError } from "../errors";
import { UnmatchedTransitionError } from "../frame-source/transition";
import { SenderConnection, reduceConnection } from "../frame-source/sender-connection";
import type { ConnectionEvent, ConnectionPhase } from "../frame-source/sender-connection";
import { reduceReceiver } from "../frame-source/shared-receiver";
import type { ReceiverEvent, ReceiverPhase, SharedReceiver } from "../frame-source/shared-receiver";
import { reduceRouter } from "../frame-source/router-lifecycle";
import type { RouterPhase } from "../frame-source/router-lifecycle";
import type { FrameSourcePlugin } from "../frame-source/types";
import type { SharedTextureReceiverBridge } from "../shared-texture-receiver";
import type { FrameForward } from "../types";

// Pure reducers: inert placeholder values only matter for their identity.
const placeholder = <T>(label: string): T => {
  const value: unknown = { label };
  return value as T;
};

const receiver = placeholder<SharedTextureReceiverBridge>("receiver");
const target = placeholder<WebContents>("target");
const forward = placeholder<FrameForward>("forward");
const lateForward = placeholder<FrameForward>("late forward");
const shared = placeholder<SharedReceiver>("shared");
// Distinct options, so a deep equality on sets still tells `a` from `b`.
const a = new SenderConnection(shared, { extraArgs: ["a"] });
const b = new SenderConnection(shared, { extraArgs: ["b"] });
const failure = new Error("receive failed");
const forwardOptions = { extraArgs: [1] };

describe("reduceConnection", () => {
  const pending: ConnectionPhase = { phase: "pending" };
  const attached: ConnectionPhase = { phase: "attached", forward };
  const detached: ConnectionPhase = { phase: "detached" };

  it.each<[string, ConnectionPhase, ConnectionEvent, ReturnType<typeof reduceConnection>]>([
    ["attachForward", pending, { kind: "forwarded", forward }, { next: attached, effects: [] }],
    ["severPending", pending, { kind: "sever" }, { next: detached, effects: [] }],
    [
      "disposeLateForward",
      detached,
      { kind: "forwarded", forward: lateForward },
      { next: detached, effects: [{ kind: "dispose-forward", forward: lateForward }] },
    ],
    [
      "detachOnDispose",
      attached,
      { kind: "dispose" },
      { next: detached, effects: [{ kind: "dispose-forward", forward }, { kind: "leave" }] },
    ],
    [
      "severAttached",
      attached,
      { kind: "sever" },
      { next: detached, effects: [{ kind: "dispose-forward", forward }] },
    ],
    [
      "notifyFps",
      attached,
      { kind: "fps", fps: 60 },
      { next: attached, effects: [{ kind: "notify-fps", fps: 60 }] },
    ],
    [
      "notifyError",
      attached,
      { kind: "error", error: failure },
      { next: attached, effects: [{ kind: "notify-error", error: failure }] },
    ],
    ["ignoreDisposeWhenDetached", detached, { kind: "dispose" }, { next: detached, effects: [] }],
    ["ignoreSeverWhenDetached", detached, { kind: "sever" }, { next: detached, effects: [] }],
    ["dropFpsWhenDetached", detached, { kind: "fps", fps: 60 }, { next: detached, effects: [] }],
    [
      "dropErrorWhenDetached",
      detached,
      { kind: "error", error: failure },
      { next: detached, effects: [] },
    ],
  ])("%s", (_name, state, event, step) => {
    expect(reduceConnection(state, event)).toStrictEqual(step);
  });

  it.each<[ConnectionPhase, ConnectionEvent]>([
    [pending, { kind: "dispose" }],
    [pending, { kind: "fps", fps: 60 }],
    [pending, { kind: "error", error: failure }],
    [attached, { kind: "forwarded", forward }],
  ])("throws UnmatchedTransitionError for %o on %o", (state, event) => {
    expect(() => reduceConnection(state, event)).toThrow(
      new UnmatchedTransitionError("sender connection", state.phase, event.kind),
    );
  });
});

describe("reduceReceiver", () => {
  const idle: ReceiverPhase = { phase: "idle", receiver };
  const receivingA: ReceiverPhase = { phase: "receiving", receiver, connections: new Set([a]) };
  const receivingAB: ReceiverPhase = { phase: "receiving", receiver, connections: new Set([a, b]) };
  const released: ReceiverPhase = { phase: "released" };
  const stoppedA: ReceiverPhase = { phase: "stopped", receiver, connections: new Set([a]) };
  const stoppedAB: ReceiverPhase = { phase: "stopped", receiver, connections: new Set([a, b]) };
  const stoppedError = new ReceiverStoppedError(10);
  const stop: ReceiverEvent = { kind: "stopped", error: stoppedError };
  const forwardFailed: ReceiverEvent = { kind: "forward-failed" };
  const stopDeliveries = [
    { kind: "deliver-error", connection: a, error: stoppedError },
    { kind: "deliver-error", connection: b, error: stoppedError },
  ] as const;
  const attachB: ReceiverEvent = { kind: "attach", connection: b, target, options: forwardOptions };
  const forwardB = {
    kind: "forward",
    receiver,
    connection: b,
    target,
    options: forwardOptions,
  } as const;
  const admitB: ReceiverEvent = { kind: "admit", connection: b, forward };
  const handForwardB = { kind: "hand-forward", connection: b, forward } as const;
  const teardown = [{ kind: "dispose-receiver", receiver }, { kind: "forget" }] as const;

  it.each<[string, ReceiverPhase, ReceiverEvent, ReturnType<typeof reduceReceiver>]>([
    ["forwardWhenIdle", idle, attachB, { next: idle, effects: [forwardB] }],
    ["forwardWhileReceiving", receivingA, attachB, { next: receivingA, effects: [forwardB] }],
    [
      "startOnFirstAttach",
      idle,
      admitB,
      {
        next: { phase: "receiving", receiver, connections: new Set([b]) },
        effects: [handForwardB, { kind: "start", receiver }],
      },
    ],
    ["joinWhileReceiving", receivingA, admitB, { next: receivingAB, effects: [handForwardB] }],
    [
      "refuseAfterRelease",
      released,
      admitB,
      { next: released, effects: [handForwardB, { kind: "sever-connection", connection: b }] },
    ],
    [
      "refuseWhenReleased",
      released,
      attachB,
      { next: released, effects: [{ kind: "sever-connection", connection: b }] },
    ],
    ["ignoreDetachWhenIdle", idle, { kind: "detach", connection: a }, { next: idle, effects: [] }],
    [
      "leaveWhileReceiving (others remain)",
      receivingAB,
      { kind: "detach", connection: b },
      { next: receivingA, effects: [] },
    ],
    [
      "leaveWhileReceiving (last one out)",
      receivingA,
      { kind: "detach", connection: a },
      { next: released, effects: [...teardown] },
    ],
    [
      "ignoreDetachWhenReleased",
      released,
      { kind: "detach", connection: a },
      { next: released, effects: [] },
    ],
    ["releaseIdle", idle, { kind: "release" }, { next: released, effects: [...teardown] }],
    [
      "releaseReceiving",
      receivingAB,
      { kind: "release" },
      {
        next: released,
        effects: [
          { kind: "sever-connection", connection: a },
          { kind: "sever-connection", connection: b },
          ...teardown,
        ],
      },
    ],
    ["ignoreReleaseWhenReleased", released, { kind: "release" }, { next: released, effects: [] }],
    [
      "broadcastFps",
      receivingAB,
      { kind: "fps", fps: 30 },
      {
        next: receivingAB,
        effects: [
          { kind: "deliver-fps", connection: a, fps: 30 },
          { kind: "deliver-fps", connection: b, fps: 30 },
        ],
      },
    ],
    [
      "broadcastError",
      receivingAB,
      { kind: "error", error: failure },
      {
        next: receivingAB,
        effects: [
          { kind: "deliver-error", connection: a, error: failure },
          { kind: "deliver-error", connection: b, error: failure },
        ],
      },
    ],
    ["ignoreFpsWhenIdle", idle, { kind: "fps", fps: 30 }, { next: idle, effects: [] }],
    ["ignoreErrorWhenIdle", idle, { kind: "error", error: failure }, { next: idle, effects: [] }],
    ["ignoreFpsWhenReleased", released, { kind: "fps", fps: 30 }, { next: released, effects: [] }],
    [
      "ignoreErrorWhenReleased",
      released,
      { kind: "error", error: failure },
      { next: released, effects: [] },
    ],
    ["stopWhileReceiving", receivingAB, stop, { next: stoppedAB, effects: [...stopDeliveries] }],
    ["ignoreStopWhenIdle", idle, stop, { next: idle, effects: [] }],
    ["ignoreStopWhenReleased", released, stop, { next: released, effects: [] }],
    ["repeatStopWhenStopped", stoppedAB, stop, { next: stoppedAB, effects: [...stopDeliveries] }],
    ["forwardWhileStopped", stoppedA, attachB, { next: stoppedA, effects: [forwardB] }],
    [
      "restartOnAttach",
      stoppedA,
      admitB,
      { next: receivingAB, effects: [handForwardB, { kind: "start", receiver }] },
    ],
    [
      "leaveWhileStopped (others remain)",
      stoppedAB,
      { kind: "detach", connection: b },
      { next: stoppedA, effects: [] },
    ],
    [
      "leaveWhileStopped (last one out)",
      stoppedA,
      { kind: "detach", connection: a },
      { next: released, effects: [...teardown] },
    ],
    [
      "leaveWhileStopped (not a member)",
      stoppedA,
      { kind: "detach", connection: b },
      { next: stoppedA, effects: [] },
    ],
    [
      "releaseStopped",
      stoppedAB,
      { kind: "release" },
      {
        next: released,
        effects: [
          { kind: "sever-connection", connection: a },
          { kind: "sever-connection", connection: b },
          ...teardown,
        ],
      },
    ],
    [
      "broadcastFpsWhileStopped",
      stoppedAB,
      { kind: "fps", fps: 30 },
      {
        next: stoppedAB,
        effects: [
          { kind: "deliver-fps", connection: a, fps: 30 },
          { kind: "deliver-fps", connection: b, fps: 30 },
        ],
      },
    ],
    [
      "broadcastErrorWhileStopped",
      stoppedAB,
      { kind: "error", error: failure },
      {
        next: stoppedAB,
        effects: [
          { kind: "deliver-error", connection: a, error: failure },
          { kind: "deliver-error", connection: b, error: failure },
        ],
      },
    ],
    ["releaseIdleOnFailedForward", idle, forwardFailed, { next: released, effects: [...teardown] }],
    [
      "ignoreFailedForwardWhileReceiving",
      receivingA,
      forwardFailed,
      { next: receivingA, effects: [] },
    ],
    ["ignoreFailedForwardWhileStopped", stoppedA, forwardFailed, { next: stoppedA, effects: [] }],
    ["ignoreFailedForwardWhenReleased", released, forwardFailed, { next: released, effects: [] }],
  ])("%s", (_name, state, event, step) => {
    expect(reduceReceiver(state, event)).toStrictEqual(step);
  });

  it("builds a new connection set instead of mutating the old one", () => {
    const before = new Set([a]);
    const state: ReceiverPhase = { phase: "receiving", receiver, connections: before };
    const joined = reduceReceiver(state, admitB);
    const left = reduceReceiver(
      { phase: "receiving", receiver, connections: new Set([a, b]) },
      {
        kind: "detach",
        connection: b,
      },
    );
    expect(before).toStrictEqual(new Set([a]));
    expect(joined.next).not.toBe(state);
    expect(left.next).toStrictEqual(receivingA);
  });

  it("keeps the other connections when one that is not attached detaches", () => {
    expect(reduceReceiver(receivingA, { kind: "detach", connection: b })).toStrictEqual({
      next: receivingA,
      effects: [],
    });
  });
});

describe("reduceRouter", () => {
  const first = placeholder<FrameSourcePlugin>("first");
  const second = placeholder<FrameSourcePlugin>("second");
  const disposed: RouterPhase = { phase: "disposed" };

  it("disposeOpen disposes every plugin in reverse registration order", () => {
    expect(
      reduceRouter({ phase: "open", plugins: [first, second] }, { kind: "dispose" }),
    ).toStrictEqual({
      next: disposed,
      effects: [
        { kind: "dispose-plugin", plugin: second },
        { kind: "dispose-plugin", plugin: first },
      ],
    });
  });

  it("disposeOpen does not reorder the open state's plugin list", () => {
    const plugins = [first, second];
    reduceRouter({ phase: "open", plugins }, { kind: "dispose" });
    expect(plugins).toStrictEqual([first, second]);
  });

  it("allowConnectWhileOpen changes nothing", () => {
    const open: RouterPhase = { phase: "open", plugins: [first] };
    expect(reduceRouter(open, { kind: "connect", ref: "a:x" })).toStrictEqual({
      next: open,
      effects: [],
    });
  });

  it("refuseConnectWhenDisposed refuses the ref", () => {
    expect(reduceRouter(disposed, { kind: "connect", ref: "a:x" })).toStrictEqual({
      next: disposed,
      effects: [{ kind: "refuse-connect", ref: "a:x" }],
    });
  });

  it("ignoreDisposeWhenDisposed changes nothing", () => {
    expect(reduceRouter(disposed, { kind: "dispose" })).toStrictEqual({
      next: disposed,
      effects: [],
    });
  });
});
