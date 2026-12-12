// Cleans a release-please release PR body (#264).
//
// release-please builds each GitHub Release's notes from the merged release PR's body, and it
// rewrites that body on every push to main. Run this right before merging the release PR:
//
//   gh pr view <n> --json body -q .body > /tmp/release-body.md \
//     && pnpm exec tsx scripts/release/clean-release-notes.mts --to-features "<message part>" \
//       < /tmp/release-body.md > /tmp/release-clean.md \
//     && gh pr edit <n> --body-file /tmp/release-clean.md
//
// Join the steps with `&&` through files, not a pipe: in a pipe `gh pr edit` still runs when
// this script refuses (exit 1) and would replace the body with empty input.
//
// It removes dev-only `bench` entries, removes the duplicates that plain merges create (the
// branch commit and the merge commit both carry the same message), and moves the entries
// matched by --to-features from "Bug Fixes" to "Features". The CHANGELOG.md files on the
// release branch are not touched.

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export type CleanOptions = {
  /** Substrings of entry messages to move from "Bug Fixes" to "Features". */
  readonly toFeatures: readonly string[];
};

type Section = { readonly heading: string; readonly body: readonly string[] };

type Chunk = {
  readonly prelude: readonly string[];
  readonly sections: readonly Section[];
  readonly postlude: readonly string[];
};

const FEATURES = "### Features";
const BUG_FIXES = "### Bug Fixes";

const isEntry = (line: string): boolean => line.startsWith("* ");

const isBench = (line: string): boolean => line.startsWith("* **bench:**");

const closesIssue = (line: string): boolean => line.includes(", closes [");

/** The message of an entry, without the commit link that differs between duplicates. */
const messageOf = (line: string): string => {
  const link = line.indexOf(" ([");
  if (link === -1) return line;
  return line.slice(0, link);
};

const isSectionEnd = (line: string): boolean =>
  line.startsWith("### ") || line.startsWith("</details>");

/** Splits the body at each `<details` line; sections never cross a component. */
const splitComponents = (lines: readonly string[]): readonly (readonly string[])[] =>
  lines.reduce<readonly (readonly string[])[]>((chunks, line) => {
    const last = chunks.at(-1);
    if (last === undefined || line.startsWith("<details")) return [...chunks, [line]];
    return [...chunks.slice(0, -1), [...last, line]];
  }, []);

const firstHeadingIndex = (lines: readonly string[]): number =>
  lines.findIndex((line) => line.startsWith("### "));

const readSections = (lines: readonly string[]): { sections: Section[]; rest: string[] } => {
  const [heading, ...after] = lines;
  if (heading === undefined || !heading.startsWith("### ")) {
    return { sections: [], rest: [...lines] };
  }
  const end = after.findIndex(isSectionEnd);
  const body = end === -1 ? after : after.slice(0, end);
  const next = end === -1 ? [] : after.slice(end);
  const tail = readSections(next);
  return { sections: [{ heading, body }, ...tail.sections], rest: tail.rest };
};

const parseChunk = (lines: readonly string[]): Chunk => {
  const start = firstHeadingIndex(lines);
  if (start === -1) return { prelude: lines, sections: [], postlude: [] };
  const { sections, rest } = readSections(lines.slice(start));
  return { prelude: lines.slice(0, start), sections, postlude: rest };
};

/** Keeps one entry per message, at the first position; prefers the one that closes an issue. */
const dedupe = (body: readonly string[]): readonly string[] => {
  const keep = new Map<string, string>();
  for (const line of body) {
    if (!isEntry(line)) continue;
    const key = messageOf(line);
    const kept = keep.get(key);
    if (kept === undefined || (!closesIssue(kept) && closesIssue(line))) keep.set(key, line);
  }
  const emitted = new Set<string>();
  return body.flatMap((line) => {
    if (!isEntry(line)) return [line];
    const key = messageOf(line);
    if (emitted.has(key)) return [];
    emitted.add(key);
    const kept = keep.get(key);
    return kept === undefined ? [] : [kept];
  });
};

const withoutBench = (section: Section): Section => ({
  heading: section.heading,
  body: section.body.filter((line) => !isBench(line)),
});

const isEmpty = (section: Section): boolean => section.body.every((line) => line.trim() === "");

const matchesAny = (line: string, patterns: readonly string[]): boolean =>
  isEntry(line) && patterns.some((pattern) => line.includes(pattern));

const appendEntries = (body: readonly string[], entries: readonly string[]): readonly string[] => {
  const lastEntry = body.findLastIndex(isEntry);
  if (lastEntry === -1) return ["", ...entries, ...body.slice(1)];
  return [...body.slice(0, lastEntry + 1), ...entries, ...body.slice(lastEntry + 1)];
};

const insertFeatures = (
  sections: readonly Section[],
  moved: readonly string[],
): readonly Section[] => {
  const existing = sections.find((section) => section.heading === FEATURES);
  if (existing !== undefined) {
    return sections.map((section) =>
      section === existing
        ? { heading: FEATURES, body: appendEntries(section.body, moved) }
        : section,
    );
  }
  const fixes = sections.findIndex((section) => section.heading === BUG_FIXES);
  const created: Section = { heading: FEATURES, body: ["", ...moved, "", ""] };
  const at = fixes === -1 ? sections.length : fixes;
  return [...sections.slice(0, at), created, ...sections.slice(at)];
};

const moveToFeatures = (
  sections: readonly Section[],
  patterns: readonly string[],
): readonly Section[] => {
  const fixes = sections.find((section) => section.heading === BUG_FIXES);
  if (fixes === undefined) return sections;
  const moved = fixes.body.filter((line) => matchesAny(line, patterns));
  if (moved.length === 0) return sections;
  const remaining = sections.map((section) =>
    section === fixes
      ? { heading: BUG_FIXES, body: fixes.body.filter((line) => !matchesAny(line, patterns)) }
      : section,
  );
  return insertFeatures(remaining, moved);
};

const cleanChunk = (chunk: Chunk, options: CleanOptions): Chunk => {
  const filtered = chunk.sections.map(withoutBench).map((section) => ({
    heading: section.heading,
    body: dedupe(section.body),
  }));
  const sections = moveToFeatures(filtered, options.toFeatures).filter(
    (section) => !isEmpty(section),
  );
  return { prelude: chunk.prelude, sections, postlude: chunk.postlude };
};

const renderChunk = (chunk: Chunk): readonly string[] => [
  ...chunk.prelude,
  ...chunk.sections.flatMap((section) => [section.heading, ...section.body]),
  ...chunk.postlude,
];

export const cleanReleaseNotes = (body: string, options: CleanOptions): string =>
  splitComponents(body.split("\n"))
    .map(parseChunk)
    .map((chunk) => cleanChunk(chunk, options))
    .flatMap(renderChunk)
    .join("\n");

const parseArgs = (args: readonly string[]): CleanOptions => ({
  toFeatures: args.flatMap((arg, index) =>
    arg === "--to-features" && args[index + 1] !== undefined ? [args[index + 1] ?? ""] : [],
  ),
});

const readStdin = async (): Promise<string> => {
  const parts: Buffer[] = [];
  for await (const part of process.stdin) parts.push(Buffer.from(part));
  return Buffer.concat(parts).toString("utf8");
};

/**
 * Why the output must not reach `gh pr edit --body-file -`, or undefined when it may.
 * An empty or component-less body would wipe the release PR's description.
 */
export const refusalOf = (input: string, output: string): string | undefined => {
  if (input.trim() === "") return "the input is empty; refusing to print an empty body";
  if (!output.includes("<details")) {
    return "the output has no <details> component section; refusing to print it";
  }
  return undefined;
};

const realPathOr = (path: string, resolve: (path: string) => string): string => {
  try {
    return resolve(path);
  } catch {
    return path;
  }
};

/**
 * True when `argvPath` is the script whose module URL is `moduleURL`. The module URL is the
 * real path (macOS `/var` is `/private/var`), so the argv path is resolved before comparing.
 */
export const isEntryPoint = (
  moduleURL: string,
  argvPath: string | undefined,
  resolve: (path: string) => string = realpathSync,
): boolean =>
  argvPath !== undefined && moduleURL === pathToFileURL(realPathOr(argvPath, resolve)).href;

const main = async (): Promise<void> => {
  const input = await readStdin();
  const output = cleanReleaseNotes(input, parseArgs(process.argv.slice(2)));
  const refusal = refusalOf(input, output);
  if (refusal !== undefined) {
    process.stderr.write(`clean-release-notes: ${refusal}\n`);
    process.exit(1);
  }
  process.stdout.write(output);
};

if (isEntryPoint(import.meta.url, process.argv[1])) {
  await main();
}
