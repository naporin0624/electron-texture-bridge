import type { WebContents } from "electron";
import type { Result } from "neverthrow";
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
  /** External senders only. Part of the shared receiver's key. Defaults to `false` */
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
  /** Throws `FrameSourceNotFoundError` when `id` is unknown */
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
  /** Throws `UnknownFrameSourceError` when no plugin's prefix matches `ref` */
  connect(ref: string, target: WebContents, options?: FrameSourceConnectOptions): FrameForward;
  /** Dispose every plugin in reverse registration order. Idempotent */
  dispose(): void;
}

/** Internal processor plugin: `err(input)` when it does not handle `input`. */
export interface Plugin<T> {
  run(input: string): Result<T, string>;
}

/** What the router's runner resolves a ref to. */
export type ResolvedFrameSource = {
  readonly plugin: FrameSourcePlugin;
  readonly id: string;
};
