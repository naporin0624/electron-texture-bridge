import type { WebContents } from "electron";
import type { ForwardStatus, FrameForward } from "../types";

/** One entry of {@link FrameSourceRouter.list}. `ref` can be passed to {@link FrameSourceRouter.connect} as is. */
export interface FrameSourceEntry {
  /** `"<prefix><id>"`, e.g. `"sender:Resolume"` */
  readonly ref: string;
  /** Text to show in a UI */
  readonly label: string;
  /** The owning plugin's `group` (e.g. an optgroup heading) */
  readonly group: string;
}

/** Options for {@link FrameSourcePlugin.connect} / {@link FrameSourceRouter.connect} */
export interface FrameSourceConnectOptions {
  /** Tag delivered to `bindSharedTextureReceiver(...).consume()`'s handler as varargs (e.g. a slot number) */
  readonly extraArgs?: readonly unknown[];
  /**
   * External senders only. Part of the shared receiver's key. When omitted it
   * is not passed to `createSharedTextureReceiver`, so the receiver's platform
   * default applies (flipped on macOS, no-op on Windows), and the connection
   * shares a receiver only with other connections that omit it
   */
  readonly flipY?: boolean;
  /** Called only when the delivery state changes (same as {@link FrameForwardOptions.onStatus}) */
  readonly onStatus?: (status: ForwardStatus) => void;
  /** Receive-side fps. With a shared receiver, delivered to every connection attached at the time */
  readonly onFps?: (fps: number) => void;
  /** Receive-side errors. With a shared receiver, delivered to every connection attached at the time */
  readonly onError?: (error: Error) => void;
}

/** One `id` / `label` pair returned by {@link FrameSourcePlugin.list} */
export interface FrameSourcePluginItem {
  readonly id: string;
  readonly label: string;
}

/**
 * One kind of frame source (a local bridge, an external Syphon/Spout
 * sender, ...). The router hands it every ref that starts with `prefix`,
 * with the prefix stripped.
 */
export interface FrameSourcePlugin {
  /** e.g. `"local:"` / `"sender:"`. Must not be empty and must be unique within a router */
  readonly prefix: string;
  readonly group: string;
  list(): readonly FrameSourcePluginItem[];
  /**
   * A plugin that can tell an unknown `id` throws `FrameSourceNotFoundError`
   * (the local plugin does; the sender plugin does not, and an unknown sender
   * fails when its receiver is created instead). A plugin may also
   * refuse once its own `dispose()` ran (the sender plugin throws
   * `FrameSourceDisposedError`); the router passes that throw through.
   */
  connect(id: string, target: WebContents, options: FrameSourceConnectOptions): FrameForward;
  /** Release the plugin's resources (shared receivers, ...). Idempotent */
  dispose?(): void;
}

/** Options for {@link createFrameSourceRouter} */
export interface FrameSourceRouterOptions {
  /**
   * A plugin's `list()` threw. That plugin counts as having no entries;
   * the other plugins' entries are still returned.
   */
  readonly onListError?: (error: Error, plugin: FrameSourcePlugin) => void;
}

/** Dispatches `"<prefix><id>"` refs to the plugin that owns the prefix */
export interface FrameSourceRouter {
  /** Every plugin's entries, in registration order */
  list(): readonly FrameSourceEntry[];
  /** Throws `UnknownFrameSourceError` when no plugin's prefix matches `ref`, and `FrameSourceRouterDisposedError` after `dispose()` */
  connect(ref: string, target: WebContents, options?: FrameSourceConnectOptions): FrameForward;
  /**
   * Dispose every plugin in reverse registration order. A throwing plugin
   * does not stop the rest; once all were attempted, the first error is
   * rethrown. Idempotent: a second call does nothing, even after a throw
   */
  dispose(): void;
}
