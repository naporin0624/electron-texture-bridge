import type { SenderInfo } from "@napolab/texture-bridge-core";

/**
 * Lifecycle of a `SenderDiscovery`, as one union (see
 * `.claude/skills/modeling-state-transitions`). Every phase keeps the last
 * sender snapshot, because `getSenders()` keeps answering after `stop()` and
 * after `dispose()`.
 */
export type DiscoveryPhase =
  | { readonly kind: "idle"; readonly senders: readonly SenderInfo[] }
  | {
      readonly kind: "polling";
      readonly timer: ReturnType<typeof setInterval>;
      readonly senders: readonly SenderInfo[];
    }
  | { readonly kind: "disposed"; readonly senders: readonly SenderInfo[] };

/**
 * `timer-started` carries the interval the `start-timer` effect created back
 * into the reducer; `listed` / `list-failed` carry the result of one
 * `listSenders()` call made by the driver on each tick.
 */
export type DiscoveryEvent =
  | { readonly kind: "start"; readonly intervalMs: number }
  | { readonly kind: "timer-started"; readonly timer: ReturnType<typeof setInterval> }
  | { readonly kind: "stop" }
  | { readonly kind: "dispose" }
  | { readonly kind: "listed"; readonly current: readonly SenderInfo[] }
  | { readonly kind: "list-failed"; readonly error: Error };

export type DiscoveryEmitName = "added" | "removed" | "updated";

export type DiscoveryEffect =
  | { readonly kind: "start-timer"; readonly intervalMs: number }
  | { readonly kind: "clear-timer"; readonly timer: ReturnType<typeof setInterval> }
  | {
      readonly kind: "emit";
      readonly name: DiscoveryEmitName;
      readonly senders: readonly SenderInfo[];
    }
  | { readonly kind: "emit-error"; readonly error: Error }
  | { readonly kind: "remove-all-listeners" };

export type DiscoveryStep = {
  readonly next: DiscoveryPhase;
  readonly effects: readonly DiscoveryEffect[];
};

const stay = (phase: DiscoveryPhase): DiscoveryStep => ({ next: phase, effects: [] });

/** Same sender: by uuid when both sides have one, otherwise by name + appName. */
const isSameSender = (a: SenderInfo, b: SenderInfo): boolean => {
  if (a.uuid && b.uuid) return a.uuid === b.uuid;
  return a.name === b.name && a.appName === b.appName;
};

const missingFrom = (
  from: readonly SenderInfo[],
  other: readonly SenderInfo[],
): readonly SenderInfo[] => from.filter((s) => !other.some((o) => isSameSender(s, o)));

/** added, then removed, then updated — the order listeners have always seen. */
const changeEffects = (
  previous: readonly SenderInfo[],
  current: readonly SenderInfo[],
): readonly DiscoveryEffect[] => {
  const added = missingFrom(current, previous);
  const removed = missingFrom(previous, current);
  if (added.length === 0 && removed.length === 0) return [];
  return [
    ...(added.length > 0
      ? [{ kind: "emit", name: "added", senders: added } satisfies DiscoveryEffect]
      : []),
    ...(removed.length > 0
      ? [{ kind: "emit", name: "removed", senders: removed } satisfies DiscoveryEffect]
      : []),
    { kind: "emit", name: "updated", senders: current },
  ];
};

const reduceIdle = (
  phase: Extract<DiscoveryPhase, { kind: "idle" }>,
  event: DiscoveryEvent,
): DiscoveryStep => {
  switch (event.kind) {
    case "start":
      return { next: phase, effects: [{ kind: "start-timer", intervalMs: event.intervalMs }] };
    case "timer-started":
      return { next: { kind: "polling", timer: event.timer, senders: phase.senders }, effects: [] };
    case "stop":
    case "listed":
    case "list-failed":
      return stay(phase);
    case "dispose":
      return {
        next: { kind: "disposed", senders: phase.senders },
        effects: [{ kind: "remove-all-listeners" }],
      };
    // mutator-disable: exhaustive never default; discovery phases and events are built only inside discovery.ts and discovery-phase.ts; public methods map to fixed event kinds, and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled discovery event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const reducePolling = (
  phase: Extract<DiscoveryPhase, { kind: "polling" }>,
  event: DiscoveryEvent,
): DiscoveryStep => {
  switch (event.kind) {
    case "start":
      return stay(phase);
    case "timer-started":
      // Only reachable if a driver started a second interval; clear it so it cannot leak.
      return { next: phase, effects: [{ kind: "clear-timer", timer: event.timer }] };
    case "stop":
      return {
        next: { kind: "idle", senders: phase.senders },
        effects: [{ kind: "clear-timer", timer: phase.timer }],
      };
    case "dispose":
      return {
        next: { kind: "disposed", senders: phase.senders },
        effects: [{ kind: "clear-timer", timer: phase.timer }, { kind: "remove-all-listeners" }],
      };
    case "listed":
      return {
        next: { ...phase, senders: event.current },
        effects: changeEffects(phase.senders, event.current),
      };
    case "list-failed":
      return { next: phase, effects: [{ kind: "emit-error", error: event.error }] };
    // mutator-disable: exhaustive never default; discovery phases and events are built only inside discovery.ts and discovery-phase.ts; public methods map to fixed event kinds, and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled discovery event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const reduceDisposed = (
  phase: Extract<DiscoveryPhase, { kind: "disposed" }>,
  event: DiscoveryEvent,
): DiscoveryStep => {
  switch (event.kind) {
    case "timer-started":
      // Only reachable if a driver started an interval after dispose; clear it.
      return { next: phase, effects: [{ kind: "clear-timer", timer: event.timer }] };
    case "start":
    case "stop":
    case "dispose":
    case "listed":
    case "list-failed":
      return stay(phase);
    // mutator-disable: exhaustive never default; discovery phases and events are built only inside discovery.ts and discovery-phase.ts; public methods map to fixed event kinds, and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled discovery event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/** Pure: no I/O, no mutation. One row per (phase, event) pair. */
export const reduceDiscovery = (phase: DiscoveryPhase, event: DiscoveryEvent): DiscoveryStep => {
  switch (phase.kind) {
    case "idle":
      return reduceIdle(phase, event);
    case "polling":
      return reducePolling(phase, event);
    case "disposed":
      return reduceDisposed(phase, event);
    // mutator-disable: exhaustive never default; discovery phases and events are built only inside discovery.ts and discovery-phase.ts; public methods map to fixed event kinds, and TS rejects a missing case
    default: {
      const _exhaustive: never = phase;
      throw new Error(`unhandled discovery phase: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};
