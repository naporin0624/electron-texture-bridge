import { describe, expect, it } from "vitest";
import { UnmatchedTransitionError, createReducer, transitionsOf } from "../frame-source/transition";

type Phase = { readonly phase: "off" } | { readonly phase: "on"; readonly level: number };
type Event = { readonly kind: "toggle" } | { readonly kind: "set"; readonly level: number };
type Effect = { readonly kind: "beep" };

const defineTransition = transitionsOf<Phase, Event, Effect>();

const turnOn = defineTransition({
  from: "off",
  on: "toggle",
  to: () => ({ next: { phase: "on", level: 1 }, effects: [{ kind: "beep" }] }),
});
const setLevel = defineTransition({
  from: "on",
  on: "set",
  to: (_state, event) => ({ next: { phase: "on", level: event.level }, effects: [] }),
});

describe("transitionsOf", () => {
  it("runs `to` with the narrowed state and event when both match", () => {
    const result = setLevel.run({
      state: { phase: "on", level: 1 },
      event: { kind: "set", level: 7 },
    });
    expect(result._unsafeUnwrap()).toEqual({ next: { phase: "on", level: 7 }, effects: [] });
  });

  it("hands the input back when only the event matches", () => {
    const input = { state: { phase: "off" }, event: { kind: "set", level: 7 } } as const;
    expect(setLevel.run(input)._unsafeUnwrapErr()).toBe(input);
  });

  it("hands the input back when only the phase matches", () => {
    const input = { state: { phase: "on", level: 1 }, event: { kind: "toggle" } } as const;
    expect(setLevel.run(input)._unsafeUnwrapErr()).toBe(input);
  });
});

describe("createReducer", () => {
  const reduce = createReducer("lamp", [turnOn, setLevel]);

  it("returns the step of the first matching row", () => {
    expect(reduce({ phase: "off" }, { kind: "toggle" })).toEqual({
      next: { phase: "on", level: 1 },
      effects: [{ kind: "beep" }],
    });
  });

  it("throws UnmatchedTransitionError naming the machine, phase and event", () => {
    expect(() => reduce({ phase: "on", level: 1 }, { kind: "toggle" })).toThrow(
      new UnmatchedTransitionError("lamp", "on", "toggle"),
    );
    const error = new UnmatchedTransitionError("lamp", "on", "toggle");
    expect(error.name).toBe("UnmatchedTransitionError");
    expect(error.message).toBe('lamp: no transition from "on" on "toggle"');
    expect(error).toBeInstanceOf(Error);
  });
});
