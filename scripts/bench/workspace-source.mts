/** The two checkouts a bench loads modules from; `base` is empty when only the head is measured. */
export type WorkspaceRoots = { readonly head: string; readonly base: string };

// Source entries of the workspace packages a measured module imports. The packages' `main` is an unbuilt `dist`.
const SOURCE_ENTRIES: ReadonlyMap<string, string> = new Map([
  ["@napolab/texture-bridge-core", "packages/core/src/index.ts"],
  ["@napolab/texture-bridge-core/electron", "packages/core/src/electron.ts"],
]);

const trimSlash = (path: string): string => path.replace(/\/$/, "");

const isInside = (path: string, root: string): boolean =>
  root !== "" && path.startsWith(`${trimSlash(root)}/`);

const rootOf = (importer: string | undefined, roots: WorkspaceRoots): string =>
  importer !== undefined && isInside(importer, roots.base) ? roots.base : roots.head;

/**
 * Resolves a workspace package to its sources in the checkout the importer lives in,
 * so a base module is measured against the base's core and not the head's.
 */
export const resolveWorkspaceSource = (
  source: string,
  importer: string | undefined,
  roots: WorkspaceRoots,
): string | undefined => {
  const entry = SOURCE_ENTRIES.get(source);
  if (entry === undefined) return undefined;
  return `${trimSlash(rootOf(importer, roots))}/${entry}`;
};
