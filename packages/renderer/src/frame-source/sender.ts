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

/**
 * A connection's lifecycle. `attached` holds its `forwardFrames`
 * registration; `detached` (disposed, or its receiver released) holds
 * nothing and receives nothing.
 */
type ConnectionState =
  | { readonly kind: "attached"; readonly forward: FrameForward }
  | { readonly kind: "detached" };

/**
 * A shared receiver's lifecycle: `idle` (created, not started, no
 * connection yet) → `receiving` (started on its first attach) → `released`
 * (its last connection detached, or the plugin was disposed). A released
 * receiver is disposed and holds nothing.
 */
type ReceiverState =
  | { readonly phase: "idle"; readonly receiver: SharedTextureReceiverBridge }
  | {
      readonly phase: "receiving";
      readonly receiver: SharedTextureReceiverBridge;
      readonly connections: Set<SenderConnection>;
    }
  | { readonly phase: "released" };

/** One `connect()`: a `forwardFrames` registration on a shared receiver. */
class SenderConnection implements FrameForward {
  private readonly shared: SharedReceiver;
  private readonly options: FrameSourceConnectOptions;
  private state: ConnectionState;

  constructor(shared: SharedReceiver, state: ConnectionState, options: FrameSourceConnectOptions) {
    this.shared = shared;
    this.state = state;
    this.options = options;
  }

  get active(): boolean {
    switch (this.state.kind) {
      case "attached":
        return this.state.forward.active;
      case "detached":
        return false;
      default: {
        const _exhaustive: never = this.state;
        throw new Error(`unhandled connection state: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  /** Detach and tell the shared receiver; the last one out releases it. Idempotent. */
  dispose(): void {
    if (!this.sever()) return;
    this.shared.detach(this);
  }

  /** Drop the forward without telling the receiver. `true` when it was still attached. */
  sever(): boolean {
    switch (this.state.kind) {
      case "attached": {
        const { forward } = this.state;
        this.state = { kind: "detached" };
        forward.dispose();
        return true;
      }
      case "detached":
        return false;
      default: {
        const _exhaustive: never = this.state;
        throw new Error(`unhandled connection state: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  deliverFps(fps: number): void {
    switch (this.state.kind) {
      case "attached":
        this.options.onFps?.(fps);
        return;
      case "detached":
        return;
      default: {
        const _exhaustive: never = this.state;
        throw new Error(`unhandled connection state: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  deliverError(error: Error): void {
    switch (this.state.kind) {
      case "attached":
        this.options.onError?.(error);
        return;
      case "detached":
        return;
      default: {
        const _exhaustive: never = this.state;
        throw new Error(`unhandled connection state: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }
}

/**
 * One receiver per (senderName, flipY choice), shared by every connection
 * to that source, so a frame is received and imported once however many
 * targets show it. `onReleased` lets the plugin drop this entry from its
 * registry — by identity, so a released entry never removes a newer one.
 */
class SharedReceiver {
  readonly key: string;
  private readonly onReleased: (shared: SharedReceiver) => void;
  private state: ReceiverState;

  constructor(
    key: string,
    receiver: SharedTextureReceiverBridge,
    onReleased: (shared: SharedReceiver) => void,
  ) {
    this.key = key;
    this.onReleased = onReleased;
    this.state = { phase: "idle", receiver };
    receiver.on("fps", (fps) => this.deliverFps(fps));
    receiver.on("error", (error) => this.deliverError(error));
  }

  /**
   * Add a connection. The first one starts the receiver (idle → receiving)
   * after its forward is attached, so an early error has a connection to
   * land on. A released receiver hands back a detached, inactive handle.
   */
  attach(target: WebContents, options: FrameSourceConnectOptions): SenderConnection {
    switch (this.state.phase) {
      case "idle": {
        const { receiver } = this.state;
        const connection = this.connectTo(receiver, target, options);
        this.state = { phase: "receiving", receiver, connections: new Set([connection]) };
        receiver.start();
        return connection;
      }
      case "receiving": {
        const connection = this.connectTo(this.state.receiver, target, options);
        this.state.connections.add(connection);
        return connection;
      }
      case "released":
        return new SenderConnection(this, { kind: "detached" }, options);
      default: {
        const _exhaustive: never = this.state;
        throw new Error(`unhandled receiver state: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  /** Remove a connection; the last one out releases the receiver. */
  detach(connection: SenderConnection): void {
    switch (this.state.phase) {
      case "receiving":
        this.state.connections.delete(connection);
        if (this.state.connections.size > 0) return;
        this.release();
        return;
      case "idle":
      case "released":
        return;
      default: {
        const _exhaustive: never = this.state;
        throw new Error(`unhandled receiver state: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  /** Detach every connection and dispose the receiver (→ released). Idempotent. */
  release(): void {
    switch (this.state.phase) {
      case "idle": {
        const { receiver } = this.state;
        this.state = { phase: "released" };
        receiver.dispose();
        this.onReleased(this);
        return;
      }
      case "receiving": {
        const { receiver, connections } = this.state;
        this.state = { phase: "released" };
        for (const connection of connections) {
          connection.sever();
        }
        receiver.dispose();
        this.onReleased(this);
        return;
      }
      case "released":
        return;
      default: {
        const _exhaustive: never = this.state;
        throw new Error(`unhandled receiver state: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  /**
   * Snapshot first: a callback may dispose a connection mid-broadcast. A
   * connection detached by an earlier callback is skipped (it is detached).
   */
  private deliverFps(fps: number): void {
    for (const connection of this.liveConnections()) {
      connection.deliverFps(fps);
    }
  }

  private deliverError(error: Error): void {
    for (const connection of this.liveConnections()) {
      connection.deliverError(error);
    }
  }

  private liveConnections(): readonly SenderConnection[] {
    switch (this.state.phase) {
      case "receiving":
        return Array.from(this.state.connections);
      case "idle":
      case "released":
        return [];
      default: {
        const _exhaustive: never = this.state;
        throw new Error(`unhandled receiver state: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  private connectTo(
    receiver: SharedTextureReceiverBridge,
    target: WebContents,
    options: FrameSourceConnectOptions,
  ): SenderConnection {
    const forward = receiver.forwardFrames(target, {
      extraArgs: options.extraArgs,
      onStatus: options.onStatus,
    });
    return new SenderConnection(this, { kind: "attached", forward }, options);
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
    return this.acquire(id, toFlipYChoice(options.flipY)).attach(target, options);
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
      shared.release();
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
