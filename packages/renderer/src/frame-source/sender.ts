import type { WebContents } from "electron";
import { listSenders } from "@napolab/texture-bridge-core";
import type { SenderInfo } from "@napolab/texture-bridge-core";
import { createSharedTextureReceiver } from "../shared-texture-receiver";
import type {
  SharedTextureReceiverBridge,
  SharedTextureReceiverOptions,
} from "../shared-texture-receiver";
import { FrameSourceDisposedError } from "../errors";
import type { FrameForward } from "../types";
import { SenderConnection } from "./sender-connection";
import { reduceSenderSource } from "./sender-source-lifecycle";
import type {
  SenderSourceEffect,
  SenderSourceEvent,
  SenderSourcePhase,
} from "./sender-source-lifecycle";
import { SharedReceiver } from "./shared-receiver";
import type { FrameSourceConnectOptions, FrameSourcePlugin, FrameSourcePluginItem } from "./types";

/** Injectable dependencies of {@link createSenderFrameSourceWith}. */
export interface SenderFrameSourceDeps {
  listSenders: () => readonly SenderInfo[];
  createReceiver: (options: SharedTextureReceiverOptions) => SharedTextureReceiverBridge;
}

/** Options for {@link createSenderFrameSource} */
export interface SenderFrameSourceOptions {
  /** Receiver polling interval in ms (only used in poll mode). Defaults to 8 */
  readonly pollIntervalMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 8;

/**
 * The connection's orientation request, derived once from
 * `FrameSourceConnectOptions.flipY`. `"platform-default"` (flipY omitted)
 * leaves the flip to `createSharedTextureReceiver`'s platform default.
 */
type FlipYChoice =
  | { readonly kind: "explicit"; readonly flipY: boolean }
  | { readonly kind: "platform-default" };

const toFlipYChoice = (flipY: boolean | undefined): FlipYChoice =>
  flipY === undefined ? { kind: "platform-default" } : { kind: "explicit", flipY };

/**
 * flipY is part of the key because it is a per-receiver setting: connections
 * that want different orientations of the same sender need separate
 * receivers. The platform default gets its own `"default"` key — it may
 * equal either explicit value, so it cannot share with them. NUL cannot
 * appear in a sender name, so the join is unambiguous.
 */
const toReceiverKey = (senderName: string, choice: FlipYChoice): string => {
  switch (choice.kind) {
    case "explicit":
      return `${senderName}\u0000${choice.flipY}`;
    case "platform-default":
      return `${senderName}\u0000default`;
    // mutator-disable: exhaustive never default; FlipYChoice is module-private and built only by toFlipYChoice, and TS rejects a missing case
    default: {
      const _exhaustive: never = choice;
      throw new Error(`unhandled flipY choice: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/** Receiver options; `flipY` is left out for the platform default. */
const toReceiverOptions = (
  senderName: string,
  pollIntervalMs: number,
  choice: FlipYChoice,
): SharedTextureReceiverOptions => {
  switch (choice.kind) {
    case "explicit":
      return { senderName, pollIntervalMs, flipY: choice.flipY };
    case "platform-default":
      return { senderName, pollIntervalMs };
    // mutator-disable: exhaustive never default; FlipYChoice is module-private and built only by toFlipYChoice, and TS rejects a missing case
    default: {
      const _exhaustive: never = choice;
      throw new Error(`unhandled flipY choice: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const toPluginItem = (sender: SenderInfo): FrameSourcePluginItem => ({
  id: sender.name,
  label: sender.appName ? `${sender.name} (${sender.appName})` : sender.name,
});

class SenderFrameSource implements FrameSourcePlugin {
  readonly prefix = "sender:";
  readonly group = "sender";
  private readonly deps: SenderFrameSourceDeps;
  private readonly pollIntervalMs: number;
  private state: SenderSourcePhase = { phase: "open", receivers: new Map() };

  constructor(deps: SenderFrameSourceDeps, pollIntervalMs: number) {
    this.deps = deps;
    this.pollIntervalMs = pollIntervalMs;
  }

  list(): readonly FrameSourcePluginItem[] {
    return this.deps.listSenders().map(toPluginItem);
  }

  /** Throws `FrameSourceDisposedError` after `dispose()` (the reducer refuses it). */
  connect(id: string, target: WebContents, options: FrameSourceConnectOptions): FrameForward {
    const choice = toFlipYChoice(options.flipY);
    const shared = this.acquire({
      kind: "connect",
      ref: `${this.prefix}${id}`,
      key: toReceiverKey(id, choice),
      options: toReceiverOptions(id, this.pollIntervalMs, choice),
    });
    const connection = new SenderConnection(shared, options);
    shared.dispatch({
      kind: "attach",
      connection,
      target,
      options: { extraArgs: options.extraArgs, onStatus: options.onStatus },
    });
    return connection;
  }

  /**
   * Release every receiver and detach every connection. The phase is
   * `disposed` before the first release runs, so a `connect()` made from a
   * callback during the release (or any time later) is refused. Idempotent.
   */
  dispose(): void {
    this.dispatch({ kind: "dispose" });
  }

  /** The receiver a `connect` event resolves to; the reducer refuses or yields exactly one. */
  private acquire(event: SenderSourceEvent): SharedReceiver {
    const shared = this.dispatch(event);
    if (shared === undefined) {
      throw new Error("sender frame source: a connect resolved no receiver");
    }
    return shared;
  }

  /**
   * The only place that assigns the state. Effects run in order; the
   * receiver a `use-receiver` effect names (directly, or through the
   * `register` follow-up of `create-receiver`) is returned.
   */
  private dispatch(event: SenderSourceEvent): SharedReceiver | undefined {
    const { next, effects } = reduceSenderSource(this.state, event);
    this.state = next;
    return effects.map((effect) => this.runEffect(effect)).find((shared) => shared !== undefined);
  }

  private runEffect(effect: SenderSourceEffect): SharedReceiver | undefined {
    switch (effect.kind) {
      case "use-receiver":
        return effect.shared;
      case "create-receiver": {
        const created = new SharedReceiver(
          effect.key,
          this.deps.createReceiver(effect.options),
          (shared) => {
            this.dispatch({ kind: "forget", shared });
          },
        );
        return this.dispatch({ kind: "register", ref: effect.ref, shared: created });
      }
      case "release-receiver":
        effect.shared.dispatch({ kind: "release" });
        return undefined;
      case "refuse-connect":
        throw new FrameSourceDisposedError(effect.ref);
      // mutator-disable: exhaustive never default; SenderSourceEffect is built only by reduceSenderSource in sender-source-lifecycle.ts (not exported from the package entry points), and TS rejects a missing case
      default: {
        const _exhaustive: never = effect;
        throw new Error(`unhandled sender source effect: ${JSON.stringify(_exhaustive)}`);
      }
      // mutator-enable
    }
  }
}

/**
 * {@link createSenderFrameSource} with injectable dependencies — the same DI
 * shape as `createTextureBridgeWith`. Lets tests and embedders swap sender
 * discovery and receiver construction with test doubles.
 */
export const createSenderFrameSourceWith = (
  deps: SenderFrameSourceDeps,
  options: SenderFrameSourceOptions = {},
): FrameSourcePlugin =>
  new SenderFrameSource(deps, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);

/**
 * Frame source plugin for external senders — Syphon on macOS, Spout on
 * Windows (prefix `"sender:"`, group `"sender"`). Connections to the same
 * sender with the same `flipY` share one `createSharedTextureReceiver`;
 * the receiver is disposed when its last connection is. An unspecified
 * `flipY` is not passed on, so `createSharedTextureReceiver` applies its
 * platform default (flipped on macOS, no-op on Windows); it shares a
 * receiver only with other unspecified connections, never with an explicit
 * `true` / `false`.
 */
export const createSenderFrameSource = (
  options: SenderFrameSourceOptions = {},
): FrameSourcePlugin =>
  createSenderFrameSourceWith(
    { listSenders, createReceiver: createSharedTextureReceiver },
    options,
  );
