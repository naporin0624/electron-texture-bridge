import { describe, expect, it } from "vitest";
import type { PreviewFrame } from "@napolab/texture-bridge-core";
import type { WebContents } from "electron";
import {
  liveBridge,
  paintRecipient,
  reduceBridge,
  reducePaintDone,
  toPreviewBounds,
} from "../bridge-phase";
import type {
  BridgeConfig,
  BridgeEvent,
  BridgePhase,
  BridgeStep,
  LiveBridge,
  NativeSender,
  PollTimer,
  PreviewTap,
} from "../bridge-phase";
import type { PreviewManager } from "../preview-manager";
import { SETTLE_FRAMES, startSizeCorrection } from "../frame-size-correction";
import type { TextureBridgeOptions } from "../types";

// Opaque stand-ins: the reducer only passes them through into effects.
const opaque = <T>(label: string): T => ({ label }) as unknown as T;

const sender = opaque<NativeSender>("sender");
const fresh = opaque<NativeSender>("fresh");
const manager = opaque<PreviewManager>("manager");
const otherManager = opaque<PreviewManager>("other-manager");
const timer = opaque<PollTimer>("timer");
const otherTimer = opaque<PollTimer>("other-timer");
const frame = opaque<PreviewFrame>("frame");
const target = opaque<WebContents>("target");

const options: TextureBridgeOptions = {
  name: "bridge",
  width: 1920,
  height: 1080,
  rendererUrl: "x",
};
const resized: TextureBridgeOptions = { ...options, width: 1280, height: 720 };
const bounds = { width: 320, height: 180 };
const otherBounds = { width: 640, height: 360 };

const off: PreviewTap = { kind: "off" };
const applied: PreviewTap = { kind: "applied", bounds };
const polling: PreviewTap = { kind: "polling", bounds, timer };

const live = (overrides: Partial<Omit<LiveBridge, "kind">> = {}): LiveBridge => ({
  ...liveBridge(sender, options, null),
  ...overrides,
});
const disposed: BridgePhase = { kind: "disposed" };

const win: BridgeConfig = { previewPolling: true, sizeCorrectionEnabled: true };
const mac: BridgeConfig = { previewPolling: false, sizeCorrectionEnabled: false };

const reduce = (phase: BridgePhase, event: BridgeEvent, config: BridgeConfig = win): BridgeStep =>
  reduceBridge(phase, event, config);

type Size = { readonly width: number; readonly height: number };

const done = (
  phase: BridgePhase,
  coded: Size | undefined,
  sent: boolean,
  config: BridgeConfig = win,
): BridgeStep => reducePaintDone(phase, coded, sent, config);

const resizeCause = new Error("new sender failed");
const rollbackError = new Error("previous sender failed too");

describe("reduceBridge — Live", () => {
  it.each<[string, BridgePhase, BridgeEvent, BridgeStep]>([
    [
      "poll-pending with the tap off → nothing to arm",
      live(),
      { kind: "poll-pending" },
      { next: live(), effects: [] },
    ],
    [
      "poll-pending with the tap applied → arm-poll again",
      live({ tap: applied }),
      { kind: "poll-pending" },
      { next: live({ tap: applied }), effects: [{ kind: "arm-poll" }] },
    ],
    [
      "poll-armed while applied → polling{timer}",
      live({ tap: applied }),
      { kind: "poll-armed", timer },
      { next: live({ tap: polling }), effects: [] },
    ],
    [
      "poll-armed while off → the timer is cancelled",
      live(),
      { kind: "poll-armed", timer },
      { next: live(), effects: [{ kind: "cancel-poll", timer }] },
    ],
    [
      "poll-armed while already polling → the new timer is cancelled",
      live({ tap: polling }),
      { kind: "poll-armed", timer: otherTimer },
      { next: live({ tap: polling }), effects: [{ kind: "cancel-poll", timer: otherTimer }] },
    ],
    [
      "poll-due while polling → applied + poll-sender",
      live({ tap: polling }),
      { kind: "poll-due" },
      { next: live({ tap: applied }), effects: [{ kind: "poll-sender", sender }] },
    ],
    [
      "poll-due while applied → no-op",
      live({ tap: applied }),
      { kind: "poll-due" },
      { next: live({ tap: applied }), effects: [] },
    ],
    ["poll-due while off → no-op", live(), { kind: "poll-due" }, { next: live(), effects: [] }],
    [
      "resize → set-window-size, stop the old sender, create one for the new size",
      live({ tap: applied }),
      { kind: "resize", width: 1280, height: 720 },
      {
        next: live({
          tap: applied,
          options: resized,
          sizeCorrection: startSizeCorrection({ width: 1280, height: 720 }, SETTLE_FRAMES),
        }),
        effects: [
          { kind: "set-window-size", options: resized },
          { kind: "stop-sender", sender },
          {
            kind: "create-sender",
            options: resized,
            attempt: { kind: "resize", previous: options },
          },
        ],
      },
    ],
    [
      "sender-created after a resize → tap off, reinstall, update the preview, emit resize",
      live({ tap: polling, options: resized, previewManager: manager }),
      { kind: "sender-created", sender: fresh, attempt: { kind: "resize", previous: options } },
      {
        next: live({ sender: fresh, tap: off, options: resized, previewManager: manager }),
        effects: [
          { kind: "cancel-poll", timer },
          { kind: "request-reconcile" },
          { kind: "update-preview-size", manager, width: 1280, height: 720 },
          { kind: "emit-resize", width: 1280, height: 720 },
        ],
      },
    ],
    [
      "sender-created after a resize without a preview manager",
      live({ options: resized }),
      { kind: "sender-created", sender: fresh, attempt: { kind: "resize", previous: options } },
      {
        next: live({ sender: fresh, options: resized }),
        effects: [{ kind: "request-reconcile" }, { kind: "emit-resize", width: 1280, height: 720 }],
      },
    ],
    [
      "sender-created after a rollback → tap off, reinstall, rethrow the resize error",
      live({ tap: applied }),
      { kind: "sender-created", sender: fresh, attempt: { kind: "rollback", cause: resizeCause } },
      {
        next: live({ sender: fresh, tap: off }),
        effects: [{ kind: "request-reconcile" }, { kind: "throw", error: resizeCause }],
      },
    ],
    [
      "sender-failed after a resize → restore the previous size and build a sender for it",
      live({ options: resized }),
      { kind: "sender-failed", error: resizeCause, attempt: { kind: "resize", previous: options } },
      {
        next: live({
          sizeCorrection: startSizeCorrection({ width: 1920, height: 1080 }, SETTLE_FRAMES),
        }),
        effects: [
          { kind: "set-window-size", options },
          { kind: "create-sender", options, attempt: { kind: "rollback", cause: resizeCause } },
        ],
      },
    ],
    [
      "reconcile-tap with the bounds already applied → no-op",
      live({ tap: applied }),
      { kind: "reconcile-tap", wanted: bounds },
      { next: live({ tap: applied }), effects: [] },
    ],
    [
      "reconcile-tap with nothing wanted and the tap off → no-op",
      live(),
      { kind: "reconcile-tap", wanted: null },
      { next: live(), effects: [] },
    ],
    [
      "reconcile-tap to new bounds → install-tap (the tap changes on tap-installed)",
      live({ tap: applied }),
      { kind: "reconcile-tap", wanted: otherBounds },
      {
        next: live({ tap: applied }),
        effects: [{ kind: "install-tap", sender, bounds: otherBounds }],
      },
    ],
    [
      "reconcile-tap to nothing while polling → off, cancel the poll, remove the tap",
      live({ tap: polling }),
      { kind: "reconcile-tap", wanted: null },
      {
        next: live(),
        effects: [
          { kind: "cancel-poll", timer },
          { kind: "remove-tap", sender },
        ],
      },
    ],
    [
      "tap-installed while off → applied",
      live(),
      { kind: "tap-installed", bounds },
      { next: live({ tap: applied }), effects: [] },
    ],
    [
      "tap-installed while applied → applied with the new bounds",
      live({ tap: applied }),
      { kind: "tap-installed", bounds: otherBounds },
      { next: live({ tap: { kind: "applied", bounds: otherBounds } }), effects: [] },
    ],
    [
      "tap-installed while polling → keeps the timer",
      live({ tap: polling }),
      { kind: "tap-installed", bounds: otherBounds },
      { next: live({ tap: { kind: "polling", bounds: otherBounds, timer } }), effects: [] },
    ],
    [
      "tap-failed while polling → off, the timer does not outlive the tap",
      live({ tap: polling }),
      { kind: "tap-failed", error: resizeCause },
      {
        next: live(),
        effects: [
          { kind: "cancel-poll", timer },
          { kind: "report-tap-unavailable", error: resizeCause },
        ],
      },
    ],
    [
      "preview-frame → fan-out-preview",
      live(),
      { kind: "preview-frame", frame },
      { next: live(), effects: [{ kind: "fan-out-preview", frame }] },
    ],
    [
      "open-preview without a manager → create-preview-manager",
      live(),
      { kind: "open-preview" },
      { next: live(), effects: [{ kind: "create-preview-manager", options }] },
    ],
    [
      "open-preview with a manager → open its window",
      live({ previewManager: manager }),
      { kind: "open-preview" },
      {
        next: live({ previewManager: manager }),
        effects: [{ kind: "open-preview-window", manager }],
      },
    ],
    [
      "preview-manager-created → keep it and open its window",
      live(),
      { kind: "preview-manager-created", manager: otherManager },
      {
        next: live({ previewManager: otherManager }),
        effects: [{ kind: "open-preview-window", manager: otherManager }],
      },
    ],
    [
      "close-preview with a manager → close its window",
      live({ previewManager: manager }),
      { kind: "close-preview" },
      {
        next: live({ previewManager: manager }),
        effects: [{ kind: "close-preview-window", manager }],
      },
    ],
    [
      "close-preview without a manager → no-op",
      live(),
      { kind: "close-preview" },
      { next: live(), effects: [] },
    ],
    [
      "register frames on a live target → register-frames",
      live(),
      { kind: "register", request: { kind: "frames", target }, targetAlive: true },
      { next: live(), effects: [{ kind: "register-frames", target, options: undefined }] },
    ],
    [
      "register on a destroyed target → refused",
      live(),
      { kind: "register", request: { kind: "frames", target }, targetAlive: false },
      { next: live(), effects: [{ kind: "refuse-forward" }] },
    ],
    [
      "register a preview with rounded bounds → register-preview, then reconcile",
      live(),
      {
        kind: "register",
        request: { kind: "preview", target, options: { width: 320.4, height: 179.6 } },
        targetAlive: true,
      },
      {
        next: live(),
        effects: [
          {
            kind: "register-preview",
            target,
            options: { width: 320.4, height: 179.6 },
            bounds,
          },
          { kind: "request-reconcile" },
        ],
      },
    ],
    [
      "register a preview with bounds that round below 1 → refused",
      live(),
      {
        kind: "register",
        request: { kind: "preview", target, options: { width: 0.4, height: 180 } },
        targetAlive: true,
      },
      { next: live(), effects: [{ kind: "refuse-forward" }] },
    ],
    [
      "dispose with the tap polling and a preview manager → the full teardown, in order",
      live({ tap: polling, previewManager: manager }),
      { kind: "dispose" },
      {
        next: disposed,
        effects: [
          { kind: "destroy-window" },
          { kind: "clear-registrations" },
          { kind: "cancel-poll", timer },
          { kind: "remove-tap", sender },
          { kind: "stop-sender", sender },
          { kind: "dispose-preview-manager", manager },
          { kind: "emit-disposed" },
        ],
      },
    ],
    [
      "dispose with the tap off and no preview manager",
      live(),
      { kind: "dispose" },
      {
        next: disposed,
        effects: [
          { kind: "destroy-window" },
          { kind: "clear-registrations" },
          { kind: "stop-sender", sender },
          { kind: "emit-disposed" },
        ],
      },
    ],
    [
      "dispose with the tap applied (no timer)",
      live({ tap: applied }),
      { kind: "dispose" },
      {
        next: disposed,
        effects: [
          { kind: "destroy-window" },
          { kind: "clear-registrations" },
          { kind: "remove-tap", sender },
          { kind: "stop-sender", sender },
          { kind: "emit-disposed" },
        ],
      },
    ],
  ])("%s", (_name, phase, event, expected) => {
    expect(reduce(phase, event)).toEqual(expected);
  });

  it("sender-failed after a rollback disposes the bridge, then throws both errors", () => {
    const step = reduce(live({ tap: applied, previewManager: manager }), {
      kind: "sender-failed",
      error: rollbackError,
      attempt: { kind: "rollback", cause: resizeCause },
    });
    expect(step.next).toEqual(disposed);
    expect(step.effects.slice(0, -1)).toEqual([
      { kind: "destroy-window" },
      { kind: "clear-registrations" },
      { kind: "remove-tap", sender },
      { kind: "stop-sender", sender },
      { kind: "dispose-preview-manager", manager },
      { kind: "emit-disposed" },
    ]);
    const last = step.effects.at(-1);
    expect(last?.kind).toBe("throw");
    const error = last?.kind === "throw" ? last.error : undefined;
    expect(error).toBeInstanceOf(AggregateError);
    expect(error).toMatchObject({
      errors: [resizeCause, rollbackError],
      cause: resizeCause,
      message:
        "resize failed and the previous sender could not be restored; the bridge was disposed",
    });
  });

  it("poll-pending never arms the poll where polling is not needed (macOS)", () => {
    expect(reduce(live({ tap: applied }), { kind: "poll-pending" }, mac)).toEqual({
      next: live({ tap: applied }),
      effects: [],
    });
  });
});

describe("paintRecipient", () => {
  it("delivers a paint through the Live phase (its sender and preview manager)", () => {
    const phase = live({ previewManager: manager });
    expect(paintRecipient(phase)).toBe(phase);
  });

  it("drops a paint after dispose: the driver only releases the texture", () => {
    expect(paintRecipient(disposed)).toBeNull();
  });
});

describe("reducePaintDone — Live", () => {
  it.each<[string, BridgePhase, boolean, BridgeStep]>([
    [
      "after a send with the tap applied → arm-poll, then tick (Windows)",
      live({ tap: applied }),
      true,
      { next: live({ tap: applied }), effects: [{ kind: "arm-poll" }, { kind: "tick-fps" }] },
    ],
    [
      "after a send that threw → no poll, still tick",
      live({ tap: applied }),
      false,
      { next: live({ tap: applied }), effects: [{ kind: "tick-fps" }] },
    ],
    [
      "while polling → no second timer",
      live({ tap: polling }),
      true,
      { next: live({ tap: polling }), effects: [{ kind: "tick-fps" }] },
    ],
    [
      "with the tap off → nothing to poll",
      live(),
      true,
      { next: live(), effects: [{ kind: "tick-fps" }] },
    ],
  ])("%s", (_label, phase, sent, step) => {
    expect(done(phase, undefined, sent)).toEqual(step);
  });

  it("never arms the poll where polling is not needed (macOS)", () => {
    expect(done(live({ tap: applied }), undefined, true, mac)).toEqual({
      next: live({ tap: applied }),
      effects: [{ kind: "tick-fps" }],
    });
  });

  describe("fps tick and the codedSize correction (#111)", () => {
    it("ticks the fps counter only when the correction is off", () => {
      expect(done(live(), { width: 1921, height: 1081 }, true, mac)).toEqual({
        next: live(),
        effects: [{ kind: "tick-fps" }],
      });
    });

    it("ticks the fps counter only when the paint has no codedSize", () => {
      expect(done(live(), undefined, true)).toEqual({
        next: live(),
        effects: [{ kind: "tick-fps" }],
      });
    });

    it("corrects a 1921x1081 frame for a 1920x1080 request", () => {
      const step = done(live(), { width: 1921, height: 1081 }, true);
      expect(step.effects).toEqual([
        { kind: "tick-fps" },
        { kind: "correct-window-size", size: { width: 1919, height: 1079 } },
      ]);
      expect(step.next).toMatchObject({
        kind: "live",
        sizeCorrection: { windowSize: { width: 1919, height: 1079 }, attempts: 1 },
      });
    });

    it("leaves an exact frame alone but keeps the state", () => {
      const step = done(live(), { width: 1920, height: 1080 }, true);
      expect(step.effects).toEqual([{ kind: "tick-fps" }]);
      expect(step.next.kind).toBe("live");
    });

    it("keeps the same phase object once the correction has settled (no copy per frame)", () => {
      const settled = live({ sizeCorrection: startSizeCorrection({ width: 1920, height: 1080 }) });
      expect(done(settled, { width: 1920, height: 1080 }, true).next).toBe(settled);
    });

    it("moves to a new phase while the correction still counts down", () => {
      const settling = live({
        sizeCorrection: startSizeCorrection({ width: 1920, height: 1080 }, SETTLE_FRAMES),
      });
      const step = done(settling, { width: 1920, height: 1080 }, true);
      expect(step.next).not.toBe(settling);
      expect(step.next).toMatchObject({ sizeCorrection: { settle: SETTLE_FRAMES - 1 } });
    });
  });
});

describe("reducePaintDone — Disposed", () => {
  it("drops the follow-up of a paint whose listener disposed the bridge (#189)", () => {
    expect(done(disposed, { width: 1921, height: 1081 }, true)).toEqual({
      next: disposed,
      effects: [],
    });
  });
});

describe("reduceBridge — Disposed", () => {
  it.each<[string, BridgeEvent, BridgeStep["effects"]]>([
    [
      "sender-created → stop the orphaned sender",
      { kind: "sender-created", sender: fresh, attempt: { kind: "resize", previous: options } },
      [{ kind: "stop-sender", sender: fresh }],
    ],
    [
      "preview-manager-created → dispose the orphaned manager",
      { kind: "preview-manager-created", manager },
      [{ kind: "dispose-preview-manager", manager }],
    ],
    [
      "poll-armed → cancel the timer",
      { kind: "poll-armed", timer },
      [{ kind: "cancel-poll", timer }],
    ],
    [
      "register → refused",
      { kind: "register", request: { kind: "frames", target }, targetAlive: true },
      [{ kind: "refuse-forward" }],
    ],
    ["resize", { kind: "resize", width: 1, height: 1 }, []],
    [
      "sender-failed",
      {
        kind: "sender-failed",
        error: resizeCause,
        attempt: { kind: "rollback", cause: resizeCause },
      },
      [],
    ],
    ["reconcile-tap", { kind: "reconcile-tap", wanted: bounds }, []],
    ["tap-installed", { kind: "tap-installed", bounds }, []],
    ["tap-failed", { kind: "tap-failed", error: resizeCause }, []],
    ["poll-due", { kind: "poll-due" }, []],
    ["poll-pending", { kind: "poll-pending" }, []],
    ["preview-frame", { kind: "preview-frame", frame }, []],
    ["open-preview", { kind: "open-preview" }, []],
    ["close-preview", { kind: "close-preview" }, []],
    ["dispose", { kind: "dispose" }, []],
  ])("%s", (_name, event, effects) => {
    expect(reduce(disposed, event)).toEqual({ next: disposed, effects });
  });
});

describe("toPreviewBounds", () => {
  it.each<[number, number, { width: number; height: number } | null]>([
    [320.4, 179.6, { width: 320, height: 180 }],
    [1, 1, { width: 1, height: 1 }],
    [0.4, 180, null],
    [320, 0.4, null],
    [Number.NaN, 180, null],
    [320, Number.POSITIVE_INFINITY, null],
  ])("(%d, %d) → %j", (width, height, expected) => {
    expect(toPreviewBounds(width, height)).toEqual(expected);
  });
});

describe("liveBridge", () => {
  it("starts live with the tap off and a fresh correction budget", () => {
    expect(liveBridge(sender, options, manager)).toEqual({
      kind: "live",
      sender,
      tap: off,
      options,
      previewManager: manager,
      sizeCorrection: startSizeCorrection({ width: 1920, height: 1080 }),
    });
  });
});
