import type { WebContents } from "electron";
import { FrameSourceNotFoundError } from "../errors";
import type { FrameForward, TextureBridge } from "../types";
import type { FrameSourceConnectOptions, FrameSourcePlugin, FrameSourcePluginItem } from "./types";

const LOCAL_PREFIX = "local:";

/** One local bridge as {@link createLocalFrameSource} sees it. */
export type LocalFrameSourceBridge = {
  readonly label: string;
  readonly bridge: TextureBridge;
};

const listBridges = (
  bridges: ReadonlyMap<string, LocalFrameSourceBridge>,
): readonly FrameSourcePluginItem[] =>
  Array.from(bridges, ([id, entry]) => ({ id, label: entry.label }));

/**
 * Forward a local bridge's frames. Only `extraArgs` / `onStatus` apply: a
 * bridge has no receive side, so `flipY` / `onFps` / `onError` are unused.
 * An unknown id throws so an IPC `invoke` rejects instead of looking connected.
 */
const connectBridge = (
  bridges: ReadonlyMap<string, LocalFrameSourceBridge>,
  id: string,
  target: WebContents,
  options: FrameSourceConnectOptions,
): FrameForward => {
  const entry = bridges.get(id);
  if (!entry) throw new FrameSourceNotFoundError(`${LOCAL_PREFIX}${id}`);
  return entry.bridge.forwardFrames(target, {
    extraArgs: options.extraArgs,
    onStatus: options.onStatus,
  });
};

/**
 * Frame source plugin for `TextureBridge`s in this process (prefix `"local:"`,
 * group `"local"`). `bridges` is kept by reference, so bridges added to the
 * map later are listed and connectable too. The bridges are owned by the
 * caller — the plugin never disposes them.
 */
export const createLocalFrameSource = (
  bridges: ReadonlyMap<string, LocalFrameSourceBridge>,
): FrameSourcePlugin => ({
  prefix: LOCAL_PREFIX,
  group: "local",
  list: () => listBridges(bridges),
  connect: (id, target, options) => connectBridge(bridges, id, target, options),
});
