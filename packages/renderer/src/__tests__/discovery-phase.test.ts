import { describe, expect, it } from "vitest";
import type { SenderInfo } from "@napolab/texture-bridge-core";
import { reduceDiscovery } from "../discovery-phase";
import type { DiscoveryEvent, DiscoveryPhase, DiscoveryStep } from "../discovery-phase";

// Real interval handles, cleared at once: the reducer only carries them around.
const makeTimer = (): ReturnType<typeof setInterval> => {
  const handle = setInterval(() => undefined, 60_000);
  clearInterval(handle);
  return handle;
};
const timer = makeTimer();
const otherTimer = makeTimer();
const vj: SenderInfo = { name: "VJ", appName: "Resolume", uuid: "abc" };
const out: SenderInfo = { name: "Out", appName: "MadMapper" };
const failure = new Error("Native error");

const idle = (senders: readonly SenderInfo[] = []): DiscoveryPhase => ({ kind: "idle", senders });
const polling = (senders: readonly SenderInfo[] = []): DiscoveryPhase => ({
  kind: "polling",
  timer,
  senders,
});
const disposed = (senders: readonly SenderInfo[] = []): DiscoveryPhase => ({
  kind: "disposed",
  senders,
});

type Row = readonly [
  name: string,
  phase: DiscoveryPhase,
  event: DiscoveryEvent,
  step: DiscoveryStep,
];

const rows: readonly Row[] = [
  // idle
  [
    "idle + start asks for a timer",
    idle([vj]),
    { kind: "start", intervalMs: 100 },
    { next: idle([vj]), effects: [{ kind: "start-timer", intervalMs: 100 }] },
  ],
  [
    "idle + timer-started begins polling",
    idle([vj]),
    { kind: "timer-started", timer },
    { next: polling([vj]), effects: [] },
  ],
  ["idle + stop is a no-op", idle([vj]), { kind: "stop" }, { next: idle([vj]), effects: [] }],
  [
    "idle + dispose drops the listeners and keeps the last snapshot",
    idle([vj]),
    { kind: "dispose" },
    { next: disposed([vj]), effects: [{ kind: "remove-all-listeners" }] },
  ],
  [
    "idle + a late listing is ignored",
    idle([vj]),
    { kind: "listed", current: [] },
    { next: idle([vj]), effects: [] },
  ],
  [
    "idle + a late failure is ignored",
    idle([vj]),
    { kind: "list-failed", error: failure },
    { next: idle([vj]), effects: [] },
  ],
  // polling
  [
    "polling + start is a no-op",
    polling([vj]),
    { kind: "start", intervalMs: 100 },
    { next: polling([vj]), effects: [] },
  ],
  [
    "polling + an unexpected timer-started clears that timer",
    polling([vj]),
    { kind: "timer-started", timer: otherTimer },
    { next: polling([vj]), effects: [{ kind: "clear-timer", timer: otherTimer }] },
  ],
  [
    "polling + stop clears the timer and keeps the snapshot",
    polling([vj]),
    { kind: "stop" },
    { next: idle([vj]), effects: [{ kind: "clear-timer", timer }] },
  ],
  [
    "polling + dispose clears the timer, then drops the listeners",
    polling([vj]),
    { kind: "dispose" },
    {
      next: disposed([vj]),
      effects: [{ kind: "clear-timer", timer }, { kind: "remove-all-listeners" }],
    },
  ],
  [
    "polling + an unchanged listing emits nothing",
    polling([vj]),
    { kind: "listed", current: [{ ...vj }] },
    { next: polling([{ ...vj }]), effects: [] },
  ],
  [
    "polling + a changed listing emits added, removed, then updated",
    polling([vj]),
    { kind: "listed", current: [out] },
    {
      next: polling([out]),
      effects: [
        { kind: "emit", name: "added", senders: [out] },
        { kind: "emit", name: "removed", senders: [vj] },
        { kind: "emit", name: "updated", senders: [out] },
      ],
    },
  ],
  [
    "polling + a failure emits error",
    polling([vj]),
    { kind: "list-failed", error: failure },
    { next: polling([vj]), effects: [{ kind: "emit-error", error: failure }] },
  ],
  // disposed
  [
    "disposed + start is a no-op",
    disposed([vj]),
    { kind: "start", intervalMs: 100 },
    { next: disposed([vj]), effects: [] },
  ],
  [
    "disposed + an unexpected timer-started clears that timer",
    disposed([vj]),
    { kind: "timer-started", timer },
    { next: disposed([vj]), effects: [{ kind: "clear-timer", timer }] },
  ],
  [
    "disposed + stop is a no-op",
    disposed([vj]),
    { kind: "stop" },
    { next: disposed([vj]), effects: [] },
  ],
  [
    "disposed + dispose is a no-op",
    disposed([vj]),
    { kind: "dispose" },
    { next: disposed([vj]), effects: [] },
  ],
  [
    "disposed + a late listing is ignored",
    disposed([vj]),
    { kind: "listed", current: [out] },
    { next: disposed([vj]), effects: [] },
  ],
  [
    "disposed + a late failure is ignored",
    disposed([vj]),
    { kind: "list-failed", error: failure },
    { next: disposed([vj]), effects: [] },
  ],
];

describe("reduceDiscovery", () => {
  it("has one row for every (phase, event) pair", () => {
    const pairs = new Set(rows.map(([, phase, event]) => `${phase.kind}/${event.kind}`));
    expect(rows).toHaveLength(3 * 6 + 1);
    expect(pairs.size).toBe(3 * 6);
  });

  it.each(rows)("%s", (_name, phase, event, step) => {
    expect(reduceDiscovery(phase, event)).toEqual(step);
  });

  it("only emits added when senders only appear", () => {
    expect(reduceDiscovery(polling([]), { kind: "listed", current: [vj] }).effects).toEqual([
      { kind: "emit", name: "added", senders: [vj] },
      { kind: "emit", name: "updated", senders: [vj] },
    ]);
  });

  it("only emits removed when senders only disappear", () => {
    expect(reduceDiscovery(polling([vj]), { kind: "listed", current: [] }).effects).toEqual([
      { kind: "emit", name: "removed", senders: [vj] },
      { kind: "emit", name: "updated", senders: [] },
    ]);
  });

  it("matches senders by uuid when both have one, ignoring name changes", () => {
    const renamed = { ...vj, name: "Renamed" };
    expect(reduceDiscovery(polling([vj]), { kind: "listed", current: [renamed] }).effects).toEqual(
      [],
    );
  });

  it("matches senders without a uuid by name and appName", () => {
    const sameNoUuid: SenderInfo = { name: "Out", appName: "MadMapper" };
    const otherApp: SenderInfo = { name: "Out", appName: "Other" };
    expect(
      reduceDiscovery(polling([out]), { kind: "listed", current: [sameNoUuid] }).effects,
    ).toEqual([]);
    expect(
      reduceDiscovery(polling([out]), { kind: "listed", current: [otherApp] }).effects,
    ).toEqual([
      { kind: "emit", name: "added", senders: [otherApp] },
      { kind: "emit", name: "removed", senders: [out] },
      { kind: "emit", name: "updated", senders: [otherApp] },
    ]);
  });

  it("falls back to name and appName when only one side has a uuid", () => {
    const withUuid: SenderInfo = { name: "Out", appName: "MadMapper", uuid: "u1" };
    expect(
      reduceDiscovery(polling([out]), { kind: "listed", current: [withUuid] }).effects,
    ).toEqual([]);
  });

  it("does not mutate the phase it reduces", () => {
    const phase = polling([vj]);
    const frozen = Object.freeze({ ...phase, senders: Object.freeze([...phase.senders]) });
    expect(() => reduceDiscovery(frozen, { kind: "listed", current: [out] })).not.toThrow();
    expect(frozen.senders).toEqual([vj]);
  });
});
