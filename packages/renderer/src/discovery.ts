import { EventEmitter } from "events";
import { listSenders } from "@napolab/texture-bridge-core";
import type { SenderInfo } from "@napolab/texture-bridge-core";
import { Result } from "neverthrow";
import { reduceDiscovery } from "./discovery-phase";
import type { DiscoveryEffect, DiscoveryEvent, DiscoveryPhase } from "./discovery-phase";
import { toError } from "./to-error";

export interface SenderDiscoveryEvents {
  updated: [senders: SenderInfo[]];
  added: [senders: SenderInfo[]];
  removed: [senders: SenderInfo[]];
  error: [error: Error];
}

/** `listSenders` with its throw folded into a Result, bound once at module scope. */
const safeListSenders = Result.fromThrowable(listSenders, toError);

/**
 * Polls `listSenders()` and emits `added` / `removed` / `updated` when the
 * set of senders changes.
 *
 * The lifecycle lives in one `DiscoveryPhase` (`discovery-phase.ts`).
 * Public methods only turn into events; `#dispatch` is the only place that
 * assigns the phase and runs the effects the reducer returns.
 */
export class SenderDiscovery extends EventEmitter {
  #phase: DiscoveryPhase = { kind: "idle", senders: [] };

  get isDisposed(): boolean {
    return this.#phase.kind === "disposed";
  }

  start(intervalMs = 1000): void {
    this.#dispatch({ kind: "start", intervalMs });
  }

  stop(): void {
    this.#dispatch({ kind: "stop" });
  }

  getSenders(): SenderInfo[] {
    return [...this.#phase.senders];
  }

  dispose(): void {
    this.#dispatch({ kind: "dispose" });
  }

  #dispatch(event: DiscoveryEvent): void {
    const { next, effects } = reduceDiscovery(this.#phase, event);
    this.#phase = next;
    for (const effect of effects) {
      this.#run(effect);
    }
  }

  #run(effect: DiscoveryEffect): void {
    switch (effect.kind) {
      case "start-timer": {
        const timer = setInterval(() => this.#tick(), effect.intervalMs);
        this.#dispatch({ kind: "timer-started", timer });
        return;
      }
      case "clear-timer":
        clearInterval(effect.timer);
        return;
      case "emit":
        this.emit(effect.name, [...effect.senders]);
        return;
      case "emit-error":
        this.emit("error", effect.error);
        return;
      case "remove-all-listeners":
        this.removeAllListeners();
        return;
      // mutator-disable: exhaustive never default; DiscoveryEffect is built only by the reducer in discovery-phase.ts; public methods map to fixed event kinds, and TS rejects a missing case
      default: {
        const _exhaustive: never = effect;
        throw new Error(`unhandled discovery effect: ${JSON.stringify(_exhaustive)}`);
      }
      // mutator-enable
    }
  }

  /** One poll: the only `listSenders()` call, consumed once here. */
  #tick(): void {
    safeListSenders().match(
      (current) => this.#dispatch({ kind: "listed", current }),
      (error) => this.#dispatch({ kind: "list-failed", error }),
    );
  }
}
