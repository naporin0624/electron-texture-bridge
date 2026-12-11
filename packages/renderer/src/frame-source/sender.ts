import type { WebContents } from "electron";
import { listSenders } from "@napolab/texture-bridge-core";
import type { SenderInfo } from "@napolab/texture-bridge-core";
import { createSharedTextureReceiver } from "../shared-texture-receiver";
import type {
  SharedTextureReceiverBridge,
  SharedTextureReceiverOptions,
} from "../shared-texture-receiver";
import type { FrameForward } from "../types";
import { SenderConnection } from "./sender-connection";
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
    default: {
      const _exhaustive: never = choice;
      throw new Error(`unhandled flipY choice: ${JSON.stringify(_exhaustive)}`);
    }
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
    default: {
      const _exhaustive: never = choice;
      throw new Error(`unhandled flipY choice: ${JSON.stringify(_exhaustive)}`);
    }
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
  private readonly receivers = new Map<string, SharedReceiver>();

  constructor(deps: SenderFrameSourceDeps, pollIntervalMs: number) {
    this.deps = deps;
    this.pollIntervalMs = pollIntervalMs;
  }

  list(): readonly FrameSourcePluginItem[] {
    return this.deps.listSenders().map(toPluginItem);
  }

  connect(id: string, target: WebContents, options: FrameSourceConnectOptions): FrameForward {
    const shared = this.acquire(id, toFlipYChoice(options.flipY));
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
   * Release every receiver and detach every connection. The registry is
   * emptied first, so a later `connect()` creates fresh receivers that no
   * old handle can reach. Idempotent.
   */
  dispose(): void {
    const entries = Array.from(this.receivers.values());
    this.receivers.clear();
    for (const shared of entries) {
      shared.dispatch({ kind: "release" });
    }
  }

  /** Drop `shared` from the registry — only while the registry still points at it. */
  private forget(shared: SharedReceiver): void {
    if (this.receivers.get(shared.key) !== shared) return;
    this.receivers.delete(shared.key);
  }

  /** Look up the receiver for (senderName, flipY choice), creating it (idle) on first use. */
  private acquire(senderName: string, choice: FlipYChoice): SharedReceiver {
    const key = toReceiverKey(senderName, choice);
    const existing = this.receivers.get(key);
    if (existing) return existing;
    const created = new SharedReceiver(
      key,
      this.deps.createReceiver(toReceiverOptions(senderName, this.pollIntervalMs, choice)),
      (shared) => this.forget(shared),
    );
    this.receivers.set(key, created);
    return created;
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
