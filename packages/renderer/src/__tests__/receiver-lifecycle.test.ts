import { describe, expect, it } from "vitest";
import { reduceReceiver } from "../receiver-lifecycle";
import type { ReceiverEvent, ReceiverPhase, ReceiverStep } from "../receiver-lifecycle";

type Timer = string;

const timer: Timer = "t1";
const otherTimer: Timer = "t2";

const idle: ReceiverPhase<Timer> = { phase: "idle" };
const starting: ReceiverPhase<Timer> = { phase: "starting" };
const polling: ReceiverPhase<Timer> = { phase: "polling", timer };
const disposed: ReceiverPhase<Timer> = { phase: "disposed" };

const start: ReceiverEvent<Timer> = { kind: "start" };
const stop: ReceiverEvent<Timer> = { kind: "stop" };
const dispose: ReceiverEvent<Timer> = { kind: "dispose" };
const tick: ReceiverEvent<Timer> = { kind: "tick" };
const started = (t: Timer): ReceiverEvent<Timer> => ({ kind: "timer-started", timer: t });

const stay = (phase: ReceiverPhase<Timer>): ReceiverStep<Timer> => ({ next: phase, effects: [] });

const TABLE: readonly (readonly [
  string,
  ReceiverPhase<Timer>,
  ReceiverEvent<Timer>,
  ReceiverStep<Timer>,
])[] = [
  // idle
  [
    "idle + start resets fps and creates the timer",
    idle,
    start,
    { next: starting, effects: [{ kind: "reset-fps" }, { kind: "create-timer" }] },
  ],
  ["idle + stop is a no-op", idle, stop, stay(idle)],
  [
    "idle + dispose stops the receiver and announces",
    idle,
    dispose,
    {
      next: disposed,
      effects: [{ kind: "stop-receiver" }, { kind: "emit-disposed" }, { kind: "remove-listeners" }],
    },
  ],
  ["idle + tick is a late tick", idle, tick, stay(idle)],
  [
    "idle + timer-started clears a timer nobody wants",
    idle,
    started(otherTimer),
    { next: idle, effects: [{ kind: "clear-timer", timer: otherTimer }] },
  ],
  // starting
  ["starting + start is a no-op", starting, start, stay(starting)],
  ["starting + stop goes back to idle", starting, stop, stay(idle)],
  [
    "starting + dispose stops the receiver and announces",
    starting,
    dispose,
    {
      next: disposed,
      effects: [{ kind: "stop-receiver" }, { kind: "emit-disposed" }, { kind: "remove-listeners" }],
    },
  ],
  ["starting + tick is a no-op", starting, tick, stay(starting)],
  ["starting + timer-started begins polling", starting, started(timer), stay(polling)],
  // polling
  ["polling + start is a no-op", polling, start, stay(polling)],
  [
    "polling + stop clears the timer",
    polling,
    stop,
    { next: idle, effects: [{ kind: "clear-timer", timer }] },
  ],
  [
    "polling + dispose clears the timer, stops the receiver and announces",
    polling,
    dispose,
    {
      next: disposed,
      effects: [
        { kind: "clear-timer", timer },
        { kind: "stop-receiver" },
        { kind: "emit-disposed" },
        { kind: "remove-listeners" },
      ],
    },
  ],
  [
    "polling + tick receives a frame",
    polling,
    tick,
    { next: polling, effects: [{ kind: "receive" }] },
  ],
  [
    "polling + timer-started clears the extra timer",
    polling,
    started(otherTimer),
    { next: polling, effects: [{ kind: "clear-timer", timer: otherTimer }] },
  ],
  // disposed
  ["disposed + start is a no-op", disposed, start, stay(disposed)],
  ["disposed + stop is a no-op", disposed, stop, stay(disposed)],
  ["disposed + dispose is idempotent", disposed, dispose, stay(disposed)],
  ["disposed + tick is a late tick", disposed, tick, stay(disposed)],
  [
    "disposed + timer-started clears the timer",
    disposed,
    started(otherTimer),
    { next: disposed, effects: [{ kind: "clear-timer", timer: otherTimer }] },
  ],
];

describe("reduceReceiver", () => {
  it.each(TABLE)("%s", (_name, phase, event, expected) => {
    expect(reduceReceiver(phase, event)).toStrictEqual(expected);
  });

  it("covers every (phase, event) pair exactly once", () => {
    const pairs = TABLE.map(([, phase, event]) => `${phase.phase}+${event.kind}`);
    expect(new Set(pairs).size).toBe(TABLE.length);
    expect(TABLE.length).toBe(4 * 5);
  });
});
