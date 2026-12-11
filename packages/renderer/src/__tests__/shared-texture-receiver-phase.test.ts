import { describe, expect, it } from "vitest";
import {
  IDLE_SLOT,
  MAX_CONSECUTIVE_TICK_ERRORS,
  reduceReceiver,
  reduceSlot,
} from "../shared-texture-receiver-phase";
import type {
  ReceiverEffect,
  ReceiverEvent,
  ReceiverPhase,
  ReceiverStep,
  SlotEvent,
  SlotPhase,
  SlotStep,
} from "../shared-texture-receiver-phase";

type V = {
  readonly timer: string;
  readonly frame: string;
  readonly slot: string;
  readonly forward: string;
  readonly shared: string;
};

type Phase = ReceiverPhase<V>;
type Event = ReceiverEvent<V>;
type Effect = ReceiverEffect<V>;
type Step = ReceiverStep<V>;

const LAST = MAX_CONSECUTIVE_TICK_ERRORS - 1;
const failure = new Error("failure");

const idle = (errors: number): Phase => ({ phase: "idle", errors });
const polling = (errors: number): Phase => ({ phase: "polling", timer: "t1", errors });
const pushing = (errors: number, held: string | null = null): Phase => ({
  phase: "pushing",
  held,
  errors,
});
const tripped: Phase = { phase: "tripped" };
const disposed: Phase = { phase: "disposed" };

const ev = {
  start: { kind: "start" },
  stop: { kind: "stop" },
  dispose: { kind: "dispose" },
  timerStarted: { kind: "timer-started", timer: "t2" },
  subscribed: { kind: "subscribed" },
  subscribeFailed: { kind: "subscribe-failed", error: failure },
  tick: { kind: "tick" },
  framePushed: { kind: "frame-pushed", frame: "f2" },
  frameHeld: { kind: "frame-held", frame: "f2" },
  pushRejected: { kind: "push-rejected", error: failure },
  failed: { kind: "failed", error: failure },
  delivered: { kind: "delivered", shared: "s1" },
  sendSettled: { kind: "send-settled", slot: "p" },
  addTarget: { kind: "add-target", forward: "fw" },
  setFlipY: { kind: "set-flip-y", flip: false },
} satisfies Record<string, Event>;

const stay = (phase: Phase): Step => ({ next: phase, effects: [] });
const run = (phase: Phase, ...effects: Effect[]): Step => ({ next: phase, effects });

const disposeTail: Effect[] = [
  { kind: "release-targets" },
  { kind: "stop-receiver" },
  { kind: "emit-disposed" },
  { kind: "remove-listeners" },
];
const pollTeardown: Effect[] = [{ kind: "clear-timer", timer: "t1" }, { kind: "drop-queues" }];
const pushTeardown: Effect[] = [{ kind: "unsubscribe" }, { kind: "drop-queues" }];
const heldTeardown: Effect[] = [
  { kind: "unsubscribe" },
  { kind: "release-handle", frame: "f1" },
  { kind: "drop-queues" },
];
const opening = run(idle(0), { kind: "reset-fps" }, { kind: "open-source" });
const releasePushed: Effect = { kind: "release-handle", frame: "f2" };
const emitFailure: Effect = { kind: "emit-error", error: failure };
const trip: Effect = { kind: "trip", error: failure };
const countFps: Effect = { kind: "count-fps", shared: "s1" };
const addTarget: Effect = { kind: "add-target", forward: "fw" };
const setFlipY: Effect = { kind: "set-flip-y", flip: false };
const strayTimer: Effect = { kind: "clear-timer", timer: "t2" };

const TABLE: readonly (readonly [string, Phase, Event, Step])[] = [
  // idle
  ["idle + start resets the count and opens the source", idle(3), ev.start, opening],
  ["idle + stop is a no-op", idle(3), ev.stop, stay(idle(3))],
  ["idle + dispose releases and announces", idle(3), ev.dispose, run(disposed, ...disposeTail)],
  [
    "idle + timer-started starts polling",
    idle(3),
    ev.timerStarted,
    stay({ phase: "polling", timer: "t2", errors: 3 }),
  ],
  ["idle + subscribed starts pushing", idle(3), ev.subscribed, stay(pushing(3))],
  [
    "idle + subscribe-failed creates the fallback timer, then emits",
    idle(0),
    ev.subscribeFailed,
    run(idle(0), { kind: "create-timer" }, emitFailure),
  ],
  ["idle + tick is a late tick", idle(3), ev.tick, stay(idle(3))],
  [
    "idle + frame-pushed releases the late frame",
    idle(3),
    ev.framePushed,
    run(idle(3), releasePushed),
  ],
  ["idle + frame-held releases the frame", idle(3), ev.frameHeld, run(idle(3), releasePushed)],
  ["idle + push-rejected is ignored", idle(3), ev.pushRejected, stay(idle(3))],
  [
    "idle + failed reports the late failure without counting it (#287, iii)",
    idle(3),
    ev.failed,
    run(idle(3), emitFailure),
  ],
  [
    "idle + failed one short of the threshold does not trip (#287, iii)",
    idle(LAST),
    ev.failed,
    run(idle(LAST), emitFailure),
  ],
  ["idle + delivered resets the count", idle(3), ev.delivered, run(idle(0), countFps)],
  [
    "idle + send-settled finishes the slot",
    idle(3),
    ev.sendSettled,
    run(idle(3), { kind: "finish-slot", slot: "p" }),
  ],
  ["idle + add-target registers it", idle(3), ev.addTarget, run(idle(3), addTarget)],
  ["idle + set-flip-y applies it", idle(3), ev.setFlipY, run(idle(3), setFlipY)],
  // polling
  ["polling + start is a no-op", polling(3), ev.start, stay(polling(3))],
  [
    "polling + stop clears the timer and keeps the count",
    polling(3),
    ev.stop,
    run(idle(3), ...pollTeardown),
  ],
  [
    "polling + dispose clears the timer first",
    polling(3),
    ev.dispose,
    run(disposed, ...pollTeardown, ...disposeTail),
  ],
  [
    "polling + timer-started clears a stray timer",
    polling(3),
    ev.timerStarted,
    run(polling(3), strayTimer),
  ],
  [
    "polling + subscribed drops a stray subscription",
    polling(3),
    ev.subscribed,
    run(polling(3), { kind: "unsubscribe" }),
  ],
  ["polling + subscribe-failed is stray", polling(3), ev.subscribeFailed, stay(polling(3))],
  ["polling + tick polls", polling(3), ev.tick, run(polling(3), { kind: "poll" })],
  [
    "polling + frame-pushed routes a late pushed frame",
    polling(3),
    ev.framePushed,
    run(polling(3), { kind: "route-frame", frame: "f2" }),
  ],
  [
    "polling + frame-held releases (polling never holds)",
    polling(3),
    ev.frameHeld,
    run(polling(3), releasePushed),
  ],
  ["polling + push-rejected counts", polling(3), ev.pushRejected, run(polling(4), emitFailure)],
  [
    "polling + push-rejected at the threshold trips",
    polling(LAST),
    ev.pushRejected,
    run(tripped, ...pollTeardown, trip),
  ],
  ["polling + failed counts", polling(3), ev.failed, run(polling(4), emitFailure)],
  [
    "polling + failed at the threshold trips",
    polling(LAST),
    ev.failed,
    run(tripped, ...pollTeardown, trip),
  ],
  ["polling + delivered resets the count", polling(3), ev.delivered, run(polling(0), countFps)],
  [
    "polling + send-settled advances the slot",
    polling(3),
    ev.sendSettled,
    run(polling(3), { kind: "advance-slot", slot: "p" }),
  ],
  ["polling + add-target registers it", polling(3), ev.addTarget, run(polling(3), addTarget)],
  ["polling + set-flip-y applies it", polling(3), ev.setFlipY, run(polling(3), setFlipY)],
  // pushing, nothing held
  ["pushing + start is a no-op", pushing(3), ev.start, stay(pushing(3))],
  [
    "pushing + stop unsubscribes and keeps the count",
    pushing(3),
    ev.stop,
    run(idle(3), ...pushTeardown),
  ],
  [
    "pushing + dispose unsubscribes first",
    pushing(3),
    ev.dispose,
    run(disposed, ...pushTeardown, ...disposeTail),
  ],
  [
    "pushing + timer-started clears a stray timer",
    pushing(3),
    ev.timerStarted,
    run(pushing(3), strayTimer),
  ],
  [
    "pushing + subscribed keeps the one live subscription",
    pushing(3),
    ev.subscribed,
    stay(pushing(3)),
  ],
  ["pushing + subscribe-failed is stray", pushing(3), ev.subscribeFailed, stay(pushing(3))],
  ["pushing + tick is a stray tick", pushing(3), ev.tick, stay(pushing(3))],
  [
    "pushing + frame-pushed routes it",
    pushing(3),
    ev.framePushed,
    run(pushing(3), { kind: "route-frame", frame: "f2" }),
  ],
  ["pushing + frame-held holds it", pushing(3), ev.frameHeld, stay(pushing(3, "f2"))],
  ["pushing + push-rejected counts", pushing(3), ev.pushRejected, run(pushing(4), emitFailure)],
  [
    "pushing + push-rejected at the threshold trips",
    pushing(LAST),
    ev.pushRejected,
    run(tripped, ...pushTeardown, trip),
  ],
  ["pushing + failed counts", pushing(3), ev.failed, run(pushing(4), emitFailure)],
  ["pushing + delivered resets the count", pushing(3), ev.delivered, run(pushing(0), countFps)],
  [
    "pushing + send-settled advances the slot",
    pushing(3),
    ev.sendSettled,
    run(pushing(3), { kind: "advance-slot", slot: "p" }),
  ],
  ["pushing + add-target registers it", pushing(3), ev.addTarget, run(pushing(3), addTarget)],
  ["pushing + set-flip-y applies it", pushing(3), ev.setFlipY, run(pushing(3), setFlipY)],
  // pushing, a frame held
  [
    "pushing{held} + stop releases the held frame",
    pushing(3, "f1"),
    ev.stop,
    run(idle(3), ...heldTeardown),
  ],
  [
    "pushing{held} + dispose releases the held frame",
    pushing(3, "f1"),
    ev.dispose,
    run(disposed, ...heldTeardown, ...disposeTail),
  ],
  [
    "pushing{held} + frame-pushed releases the older held frame first (#115)",
    pushing(3, "f1"),
    ev.framePushed,
    run(pushing(3), { kind: "release-handle", frame: "f1" }, { kind: "route-frame", frame: "f2" }),
  ],
  [
    "pushing{held} + frame-held supersedes the held frame",
    pushing(3, "f1"),
    ev.frameHeld,
    run(pushing(3, "f2"), { kind: "release-handle", frame: "f1" }),
  ],
  [
    "pushing{held} + failed at the threshold releases the held frame",
    pushing(LAST, "f1"),
    ev.failed,
    run(tripped, ...heldTeardown, trip),
  ],
  [
    "pushing{held} + send-settled idles the slot, then routes the held frame",
    pushing(3, "f1"),
    ev.sendSettled,
    run(pushing(3), { kind: "finish-slot", slot: "p" }, { kind: "route-frame", frame: "f1" }),
  ],
  [
    "pushing{held} + delivered keeps the held frame",
    pushing(3, "f1"),
    ev.delivered,
    run(pushing(0, "f1"), countFps),
  ],
  // tripped
  ["tripped + start resets and opens the source", tripped, ev.start, opening],
  ["tripped + stop stays tripped (i)", tripped, ev.stop, stay(tripped)],
  ["tripped + dispose releases and announces", tripped, ev.dispose, run(disposed, ...disposeTail)],
  [
    "tripped + timer-started clears a stray timer",
    tripped,
    ev.timerStarted,
    run(tripped, strayTimer),
  ],
  [
    "tripped + subscribed drops a stray subscription",
    tripped,
    ev.subscribed,
    run(tripped, { kind: "unsubscribe" }),
  ],
  ["tripped + subscribe-failed is stray", tripped, ev.subscribeFailed, stay(tripped)],
  ["tripped + tick is a late tick", tripped, ev.tick, stay(tripped)],
  [
    "tripped + frame-pushed releases the late frame",
    tripped,
    ev.framePushed,
    run(tripped, releasePushed),
  ],
  ["tripped + frame-held releases the frame", tripped, ev.frameHeld, run(tripped, releasePushed)],
  ["tripped + push-rejected is ignored", tripped, ev.pushRejected, stay(tripped)],
  [
    "tripped + failed reports the late failure without tripping again (#287, iii)",
    tripped,
    ev.failed,
    run(tripped, emitFailure),
  ],
  [
    "tripped + delivered goes idle with the count at 0 (ii)",
    tripped,
    ev.delivered,
    run(idle(0), countFps),
  ],
  [
    "tripped + send-settled finishes the slot",
    tripped,
    ev.sendSettled,
    run(tripped, { kind: "finish-slot", slot: "p" }),
  ],
  ["tripped + add-target registers it", tripped, ev.addTarget, run(tripped, addTarget)],
  ["tripped + set-flip-y applies it", tripped, ev.setFlipY, run(tripped, setFlipY)],
  // disposed
  ["disposed + start is refused", disposed, ev.start, stay(disposed)],
  ["disposed + stop is a no-op", disposed, ev.stop, stay(disposed)],
  ["disposed + dispose is idempotent", disposed, ev.dispose, stay(disposed)],
  [
    "disposed + timer-started clears a stray timer",
    disposed,
    ev.timerStarted,
    run(disposed, strayTimer),
  ],
  [
    "disposed + subscribed drops a stray subscription",
    disposed,
    ev.subscribed,
    run(disposed, { kind: "unsubscribe" }),
  ],
  ["disposed + subscribe-failed is stray", disposed, ev.subscribeFailed, stay(disposed)],
  ["disposed + tick is a late tick", disposed, ev.tick, stay(disposed)],
  [
    "disposed + frame-pushed releases the late frame",
    disposed,
    ev.framePushed,
    run(disposed, releasePushed),
  ],
  [
    "disposed + frame-held releases the frame",
    disposed,
    ev.frameHeld,
    run(disposed, releasePushed),
  ],
  ["disposed + push-rejected is ignored", disposed, ev.pushRejected, stay(disposed)],
  ["disposed + failed is ignored", disposed, ev.failed, stay(disposed)],
  ["disposed + delivered is ignored", disposed, ev.delivered, stay(disposed)],
  [
    "disposed + send-settled finishes the slot",
    disposed,
    ev.sendSettled,
    run(disposed, { kind: "finish-slot", slot: "p" }),
  ],
  ["disposed + add-target is refused", disposed, ev.addTarget, stay(disposed)],
  ["disposed + set-flip-y is ignored", disposed, ev.setFlipY, stay(disposed)],
];

describe("reduceReceiver", () => {
  it.each(TABLE)("%s", (_name, phase, event, expected) => {
    expect(reduceReceiver(phase, event)).toEqual(expected);
  });

  it("covers every (phase, event) pair", () => {
    const covered = new Set(TABLE.map(([, phase, event]) => `${phase.phase}+${event.kind}`));
    const phases = ["idle", "polling", "pushing", "tripped", "disposed"];
    const missing = phases.flatMap((phase) =>
      Object.values(ev)
        .map((event) => `${phase}+${event.kind}`)
        .filter((pair) => !covered.has(pair)),
    );
    expect(missing).toEqual([]);
  });

  it("keeps the phase object when a delivered send finds the count at 0", () => {
    const phase = pushing(0, "f1");
    expect(reduceReceiver(phase, ev.delivered).next).toBe(phase);
  });

  it("counts up to the threshold, one emit per failure, and trips on the last", () => {
    const steps = Array.from({ length: MAX_CONSECUTIVE_TICK_ERRORS }).reduce<Step[]>(
      (acc) => [...acc, reduceReceiver(acc.at(-1)?.next ?? polling(0), ev.failed)],
      [],
    );
    expect(steps.slice(0, -1).every((step) => step.next.phase === "polling")).toBe(true);
    expect(steps.at(-1)?.next).toEqual(tripped);
  });
});

type Slot = SlotPhase<string>;
type SlotEv = SlotEvent<string>;

const sending = (queued: string | null): Slot => ({ phase: "sending", queued });
const offer = (shared: string): SlotEv => ({ kind: "offer", shared });
const drop: SlotEv = { kind: "drop" };
const advance: SlotEv = { kind: "advance" };
const finish: SlotEv = { kind: "finish" };

const SLOT_TABLE: readonly (readonly [string, Slot, SlotEv, SlotStep<string>])[] = [
  [
    "idle + offer sends",
    IDLE_SLOT,
    offer("a"),
    { next: sending(null), effects: [{ kind: "send", shared: "a" }] },
  ],
  ["idle + drop is a no-op", IDLE_SLOT, drop, { next: IDLE_SLOT, effects: [] }],
  ["idle + advance is a no-op", IDLE_SLOT, advance, { next: IDLE_SLOT, effects: [] }],
  ["idle + finish is a no-op", IDLE_SLOT, finish, { next: IDLE_SLOT, effects: [] }],
  ["sending + offer queues", sending(null), offer("b"), { next: sending("b"), effects: [] }],
  [
    "sending{queued} + offer supersedes the queued frame",
    sending("a"),
    offer("b"),
    { next: sending("b"), effects: [{ kind: "release", shared: "a" }] },
  ],
  ["sending + drop is a no-op", sending(null), drop, { next: sending(null), effects: [] }],
  [
    "sending{queued} + drop releases it",
    sending("a"),
    drop,
    { next: sending(null), effects: [{ kind: "release", shared: "a" }] },
  ],
  ["sending + advance goes idle", sending(null), advance, { next: IDLE_SLOT, effects: [] }],
  [
    "sending{queued} + advance sends the queued frame",
    sending("a"),
    advance,
    { next: sending(null), effects: [{ kind: "send", shared: "a" }] },
  ],
  ["sending + finish goes idle", sending(null), finish, { next: IDLE_SLOT, effects: [] }],
  [
    "sending{queued} + finish releases it",
    sending("a"),
    finish,
    { next: IDLE_SLOT, effects: [{ kind: "release", shared: "a" }] },
  ],
];

describe("reduceSlot", () => {
  it.each(SLOT_TABLE)("%s", (_name, slot, event, expected) => {
    expect(reduceSlot(slot, event)).toEqual(expected);
  });

  it("keeps the slot object when dropping an empty queue", () => {
    const slot = sending(null);
    expect(reduceSlot(slot, drop).next).toBe(slot);
  });
});
