import type { WebContents } from "electron";
import { Result, err, ok } from "neverthrow";
import { FrameSourcePrefixConflictError, UnknownFrameSourceError } from "../errors";
import { toError } from "../to-error";
import type { FrameForward } from "../types";
import { createRunner } from "./runner";
import type { Plugin } from "./runner";
import type {
  FrameSourceConnectOptions,
  FrameSourceEntry,
  FrameSourcePlugin,
  FrameSourcePluginItem,
  FrameSourceRouter,
  FrameSourceRouterOptions,
} from "./types";

/** What the runner resolves a ref to: the owning plugin and the ref without its prefix. */
type ResolvedFrameSource = {
  readonly plugin: FrameSourcePlugin;
  readonly id: string;
};

/** Throws when a prefix is empty or registered twice — a router can never dispatch those. */
const assertPrefixes = (plugins: readonly FrameSourcePlugin[]): void => {
  const seen = new Set<string>();
  for (const plugin of plugins) {
    if (plugin.prefix === "" || seen.has(plugin.prefix)) {
      throw new FrameSourcePrefixConflictError(plugin.prefix);
    }
    seen.add(plugin.prefix);
  }
};

/** Wrap a public plugin as a processor: strip its prefix, or `err(ref)` when it is not ours. */
const toProcessor = (plugin: FrameSourcePlugin): Plugin<ResolvedFrameSource> => ({
  run(ref) {
    if (!ref.startsWith(plugin.prefix)) return err(ref);
    return ok({ plugin, id: ref.slice(plugin.prefix.length) });
  },
});

/** Longest prefix first, so `"a:b:"` is tried before `"a:"`. Does not mutate the input. */
const sortBySpecificity = (plugins: readonly FrameSourcePlugin[]): readonly FrameSourcePlugin[] =>
  [...plugins].sort((a, b) => b.prefix.length - a.prefix.length);

/** `plugin.list()` with its throw folded into a Result, bound once at module scope. */
const safeList = Result.fromThrowable(
  (plugin: FrameSourcePlugin): readonly FrameSourcePluginItem[] => plugin.list(),
  toError,
);

/** `plugin.dispose()` with its throw folded into a Result, so one failure cannot skip the rest. */
const safeDispose = Result.fromThrowable(
  (plugin: FrameSourcePlugin): void => plugin.dispose?.(),
  toError,
);

/** Throw the first error of `results`, if any. */
const throwFirstError = (results: readonly Result<void, Error>[]): void =>
  Result.combine([...results]).match(
    () => undefined,
    (error) => {
      throw error;
    },
  );

const toEntries = (
  plugin: FrameSourcePlugin,
  items: readonly FrameSourcePluginItem[],
): readonly FrameSourceEntry[] =>
  items.map((item) => ({
    ref: `${plugin.prefix}${item.id}`,
    label: item.label,
    group: plugin.group,
  }));

/** One plugin's entries; a throwing `list()` is reported and counts as none. */
const listPlugin = (
  plugin: FrameSourcePlugin,
  onListError: FrameSourceRouterOptions["onListError"],
): readonly FrameSourceEntry[] =>
  safeList(plugin)
    .orTee((error) => onListError?.(error, plugin))
    .map((items) => toEntries(plugin, items))
    .unwrapOr([]);

/** The router's lifecycle: `open` until the first `dispose()`, then `disposed` for good. */
type RouterState = { readonly kind: "open" } | { readonly kind: "disposed" };

class FrameSourceRouterImpl implements FrameSourceRouter {
  private readonly plugins: readonly FrameSourcePlugin[];
  private readonly runner: (ref: string) => Result<ResolvedFrameSource, string>;
  private readonly onListError: FrameSourceRouterOptions["onListError"];
  private state: RouterState = { kind: "open" };

  constructor(plugins: readonly FrameSourcePlugin[], options: FrameSourceRouterOptions) {
    this.plugins = plugins;
    this.runner = createRunner(sortBySpecificity(plugins).map(toProcessor));
    this.onListError = options.onListError;
  }

  list(): readonly FrameSourceEntry[] {
    return this.plugins.flatMap((plugin) => listPlugin(plugin, this.onListError));
  }

  connect(ref: string, target: WebContents, options: FrameSourceConnectOptions = {}): FrameForward {
    return this.runner(ref).match(
      ({ plugin, id }) => plugin.connect(id, target, options),
      (unmatched) => {
        throw new UnknownFrameSourceError(unmatched);
      },
    );
  }

  dispose(): void {
    switch (this.state.kind) {
      case "open":
        this.state = { kind: "disposed" };
        throwFirstError([...this.plugins].reverse().map((plugin) => safeDispose(plugin)));
        return;
      case "disposed":
        return;
      default: {
        const _exhaustive: never = this.state;
        throw new Error(`unhandled router state: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }
}

/**
 * Build a router that dispatches `"<prefix><id>"` refs to the plugin owning
 * the prefix (longest prefix wins). Throws `FrameSourcePrefixConflictError`
 * for an empty or duplicate prefix.
 */
export const createFrameSourceRouter = (
  plugins: readonly FrameSourcePlugin[],
  options: FrameSourceRouterOptions = {},
): FrameSourceRouter => {
  assertPrefixes(plugins);
  return new FrameSourceRouterImpl([...plugins], options);
};
