import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FpsCounter } from "../fps-counter";

/** Tick `counter` `count` times at the current fake time; return the last result. */
const tickTimes = (counter: FpsCounter, count: number): number | null => {
  const results = Array.from({ length: count }, () => counter.tick());
  return results.at(-1) ?? null;
};

describe("FpsCounter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns null until one second has elapsed", () => {
    const counter = new FpsCounter();

    expect(tickTimes(counter, 10)).toBeNull();
    vi.setSystemTime(999);
    expect(counter.tick()).toBeNull();
  });

  it("reports frames per second at exactly 1000 ms", () => {
    const counter = new FpsCounter();

    tickTimes(counter, 59);
    vi.setSystemTime(1000);

    expect(counter.tick()).toBe(60);
  });

  it("divides by the real elapsed time: 60 frames over 2 s is 30 fps", () => {
    const counter = new FpsCounter();

    tickTimes(counter, 59);
    vi.setSystemTime(2000);

    expect(counter.tick()).toBe(30);
  });

  it("starts a new window after reporting", () => {
    const counter = new FpsCounter();
    vi.setSystemTime(1000);
    expect(counter.tick()).toBe(1);

    tickTimes(counter, 9);
    vi.setSystemTime(1999);
    expect(counter.tick()).toBeNull();
    vi.setSystemTime(2000);
    expect(counter.tick()).toBe(11);
  });

  it("reset() discards accumulated frames and restarts the window", () => {
    const counter = new FpsCounter();
    tickTimes(counter, 30);
    vi.setSystemTime(500);

    counter.reset();
    vi.setSystemTime(1499);
    expect(counter.tick()).toBeNull();
    vi.setSystemTime(1500);
    expect(counter.tick()).toBe(2);
  });
});
