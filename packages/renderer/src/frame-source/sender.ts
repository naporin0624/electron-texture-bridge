import type { WebContents } from "electron";
import { listSenders } from "@napolab/texture-bridge-core";
import type { SenderInfo } from "@napolab/texture-bridge-core";
import { createSharedTextureReceiver } from "../shared-texture-receiver";
import type {
  SharedTextureReceiverBridge,
  SharedTextureReceiverOptions,
} from "../shared-texture-receiver";
import type { FrameForward } from "../types";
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
 * One receiver per (senderName, flipY), shared by every connection to that
 * source, so a frame is received and imported once however many targets
 * show it. `key` is kept so a release can tell whether the registry still
 * points at this entry.
 */
type SharedReceiver = {
  readonly key: string;
  readonly receiver: SharedTextureReceiverBridge;
  readonly connections: Set<SenderConnection>;
};

/**
 * flipY is part of the key because it is a per-receiver setting: connections
 * that want different orientations of the same sender need separate
 * receivers. An unspecified flipY gets its own `"default"` key — the
 * receiver then applies its platform default, which may equal either
 * explicit value, so it cannot share with them. NUL cannot appear in a
 * sender name, so the join is unambiguous.
 */
const toReceiverKey = (senderName: string, flipY: boolean | undefined): string =>
  `${senderName}\u0000${flipY ?? "default"}`;

/** Receiver options; `flipY` is left out when unspecified so the receiver's platform default applies. */
const toReceiverOptions = (
  senderName: string,
  pollIntervalMs: number,
  flipY: boolean | undefined,
): SharedTextureReceiverOptions => {
  if (flipY === undefined) return { senderName, pollIntervalMs };
  return { senderName, pollIntervalMs, flipY };
};

const toPluginItem = (sender: SenderInfo): FrameSourcePluginItem => ({
  id: sender.name,
  label: sender.appName ? `${sender.name} (${sender.appName})` : sender.name,
});

/** Snapshot first: a callback may dispose its own connection mid-broadcast. */
const broadcastFps = (shared: SharedReceiver, fps: number): void => {
  for (const connection of Array.from(shared.connections)) {
    connection.options.onFps?.(fps);
  }
};

const broadcastError = (shared: SharedReceiver, error: Error): void => {
  for (const connection of Array.from(shared.connections)) {
    connection.options.onError?.(error);
  }
};

/** One `connect()`: a `forwardFrames` registration on a shared receiver. */
class SenderConnection implements FrameForward {
  readonly options: FrameSourceConnectOptions;
  private readonly owner: SenderFrameSource;
  private readonly shared: SharedReceiver;
  private readonly forward: FrameForward;
  private disposed = false;

  constructor(
    owner: SenderFrameSource,
    shared: SharedReceiver,
    target: WebContents,
    options: FrameSourceConnectOptions,
  ) {
    this.owner = owner;
    this.shared = shared;
    this.options = options;
    this.forward = shared.receiver.forwardFrames(target, {
      extraArgs: options.extraArgs,
      onStatus: options.onStatus,
    });
  }

  get active(): boolean {
    return !this.disposed && this.forward.active;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.forward.dispose();
    this.owner.release(this.shared, this);
  }
}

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
    const shared = this.acquire(id, options.flipY);
    const connection = new SenderConnection(this, shared, target, options);
    shared.connections.add(connection);
    // Started after the first forward is attached, so an early error has a
    // connection to land on. Idempotent for later connections.
    shared.receiver.start();
    return connection;
  }

  /**
   * Detach `connection`. The last one out disposes the receiver — but only
   * while the registry still holds this entry: after `dispose()` (or once
   * the key was re-created) a stale connection must not touch anything new.
   */
  release(shared: SharedReceiver, connection: SenderConnection): void {
    shared.connections.delete(connection);
    if (shared.connections.size > 0) return;
    if (this.receivers.get(shared.key) !== shared) return;
    this.receivers.delete(shared.key);
    shared.receiver.dispose();
  }

  dispose(): void {
    for (const shared of this.receivers.values()) {
      shared.receiver.dispose();
    }
    this.receivers.clear();
  }

  /** Look up the receiver for (senderName, flipY), creating it on first use. */
  private acquire(senderName: string, flipY: boolean | undefined): SharedReceiver {
    const key = toReceiverKey(senderName, flipY);
    const existing = this.receivers.get(key);
    if (existing) return existing;
    const created = this.createShared(key, senderName, flipY);
    this.receivers.set(key, created);
    return created;
  }

  /** A target-less receiver whose fps / errors go to every attached connection. Not started. */
  private createShared(
    key: string,
    senderName: string,
    flipY: boolean | undefined,
  ): SharedReceiver {
    const shared: SharedReceiver = {
      key,
      receiver: this.deps.createReceiver(toReceiverOptions(senderName, this.pollIntervalMs, flipY)),
      connections: new Set(),
    };
    shared.receiver.on("fps", (fps) => broadcastFps(shared, fps));
    shared.receiver.on("error", (error) => broadcastError(shared, error));
    return shared;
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
