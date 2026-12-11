/**
 * Fails when a `#[napi]` export of packages/native can differ between Linux and macOS/Windows (#231).
 *
 * CI generates packages/native/index.d.ts on Linux (#223), so an export behind `#[cfg(target_os = …)]`, or
 * inside a cfg-gated `mod` / `impl`, would be missing from those typings — and a stale or missing entry for it
 * would go unnoticed. Platform differences belong inside function bodies or behind non-`#[napi]` helpers.
 *
 * Usage: `tsx scripts/native-typings/check-napi-cfg.mts [packages/native/src]`
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type Token = {
  readonly text: string;
  readonly line: number;
  /** Offsets into the source, so diagnostics can quote it verbatim. */
  readonly start: number;
  readonly end: number;
};

export type Violation = { readonly file: string; readonly line: number; readonly message: string };

/** Where a cfg that gates an item or a whole scope was written. */
type Gate = { readonly file: string; readonly line: number; readonly predicate: string };

type Attribute = { readonly tokens: readonly Token[]; readonly line: number };

type Item = {
  readonly attributes: readonly Attribute[];
  /** Tokens after the attributes, up to and including the terminating `;` or `}`. */
  readonly tokens: readonly Token[];
  /** Tokens inside the item's top-level `{ … }`, when it has one. */
  readonly body: readonly Token[] | undefined;
};

export type ReadFile = (path: string) => string | undefined;

const RULE = ".claude/rules/native-napi-exports.md";

const WHY =
  "CI generates packages/native/index.d.ts on Linux (#223), so a cfg that can differ between Linux and macOS/Windows drops or changes this export there. Keep #[napi] exports unconditional: put the platform difference inside the function body or behind a non-#[napi] helper.";

/** A Map, not an object literal: tokens such as `constructor` or `toString` must not hit Object.prototype. */
const OPENERS: ReadonlyMap<string, string> = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
]);

/** Items whose first top-level `{ … }` ends them; others (`const`, `static`, `type`, `use`) end at `;`. */
const BRACE_ENDED = new Set([
  "fn",
  "mod",
  "impl",
  "trait",
  "struct",
  "enum",
  "union",
  "extern",
  "macro_rules",
]);

const KEYWORDS = new Set([...BRACE_ENDED, "type", "use", "const", "static"]);

const isIdentStart = (c: string): boolean => /[A-Za-z_]/.test(c);
const isIdentChar = (c: string): boolean => /[A-Za-z0-9_]/.test(c);

/**
 * Splits Rust source into identifiers, literals and single-character punctuation, skipping whitespace,
 * line and nested block comments, string / byte-string / raw-string literals and char literals.
 */
class Lexer {
  readonly #src: string;
  #pos = 0;
  #line = 1;
  readonly #tokens: Token[] = [];

  constructor(src: string) {
    this.#src = src;
  }

  run(): readonly Token[] {
    while (this.#pos < this.#src.length) this.#step();
    return this.#tokens;
  }

  #peek(offset = 0): string {
    return this.#src[this.#pos + offset] ?? "";
  }

  #advance(count = 1): void {
    const stop = Math.min(this.#pos + count, this.#src.length);
    while (this.#pos < stop) {
      if (this.#src[this.#pos] === "\n") this.#line += 1;
      this.#pos += 1;
    }
  }

  #emit(start: number, line: number): void {
    this.#tokens.push({ text: this.#src.slice(start, this.#pos), line, start, end: this.#pos });
  }

  #step(): void {
    const c = this.#peek();
    if (/\s/.test(c)) return this.#advance();
    if (c === "/" && this.#peek(1) === "/") return this.#skipLineComment();
    if (c === "/" && this.#peek(1) === "*") return this.#skipBlockComment();
    const start = this.#pos;
    const line = this.#line;
    if (this.#rawStringHashes() !== undefined) return this.#lexRawString(start, line);
    if (c === '"' || ((c === "b" || c === "c") && this.#peek(1) === '"'))
      return this.#lexString(start, line);
    if (c === "'" || (c === "b" && this.#peek(1) === "'")) return this.#lexQuote(start, line);
    if (isIdentStart(c) || /[0-9]/.test(c)) return this.#lexWord(start, line);
    this.#advance();
    this.#emit(start, line);
  }

  #skipLineComment(): void {
    while (this.#pos < this.#src.length && this.#peek() !== "\n") this.#advance();
  }

  #skipBlockComment(): void {
    const depth = { value: 0 };
    do {
      if (this.#peek() === "/" && this.#peek(1) === "*") {
        depth.value += 1;
        this.#advance(2);
      } else if (this.#peek() === "*" && this.#peek(1) === "/") {
        depth.value -= 1;
        this.#advance(2);
      } else {
        this.#advance();
      }
    } while (depth.value > 0 && this.#pos < this.#src.length);
  }

  /** `r"…"`, `r#"…"#`, `br##"…"##`: the number of `#`s, or undefined when this is not a raw string. */
  #rawStringHashes(): number | undefined {
    const prefix = this.#peek() === "b" || this.#peek() === "c" ? 1 : 0;
    if (this.#peek(prefix) !== "r") return undefined;
    const hashes = this.#src.slice(this.#pos + prefix + 1).match(/^#*/)?.[0].length ?? 0;
    return this.#peek(prefix + 1 + hashes) === '"' ? hashes : undefined;
  }

  #lexRawString(start: number, line: number): void {
    const hashes = this.#rawStringHashes() ?? 0;
    const close = `"${"#".repeat(hashes)}`;
    const open = this.#src.indexOf('"', this.#pos);
    const end = this.#src.indexOf(close, open + 1);
    this.#advance((end < 0 ? this.#src.length : end + close.length) - this.#pos);
    this.#emit(start, line);
  }

  #lexString(start: number, line: number): void {
    this.#advance(this.#peek() === '"' ? 1 : 2);
    while (this.#pos < this.#src.length && this.#peek() !== '"') {
      this.#advance(this.#peek() === "\\" ? 2 : 1);
    }
    this.#advance();
    this.#emit(start, line);
  }

  /** A char literal (`'x'`, `'\n'`, `b'x'`) or a lifetime (`'a`), which is emitted as `'` plus an identifier. */
  #lexQuote(start: number, line: number): void {
    const quote = this.#peek() === "b" ? 1 : 0;
    const escaped = this.#peek(quote + 1) === "\\";
    const isChar = escaped || this.#peek(quote + 2) === "'";
    if (!isChar) {
      this.#advance();
      this.#emit(start, line);
      return;
    }
    this.#advance(quote + 1);
    if (escaped) this.#advance(2);
    while (this.#pos < this.#src.length && this.#peek() !== "'") this.#advance();
    this.#advance();
    this.#emit(start, line);
  }

  #lexWord(start: number, line: number): void {
    if (this.#peek() === "r" && this.#peek(1) === "#" && isIdentStart(this.#peek(2)))
      this.#advance(2);
    while (this.#pos < this.#src.length && isIdentChar(this.#peek())) this.#advance();
    this.#emit(start, line);
  }
}

export const tokenize = (source: string): readonly Token[] => new Lexer(source).run();

/** Index of the token closing the group opened at `open`, or the last index when it is unbalanced. */
const closingIndex = (tokens: readonly Token[], open: number): number => {
  const stack: string[] = [];
  for (const [index, token] of tokens.entries()) {
    if (index < open) continue;
    const closer = OPENERS.get(token.text);
    if (closer !== undefined) stack.push(closer);
    else if (token.text === stack.at(-1)) stack.pop();
    if (stack.length === 0) return index;
  }
  return tokens.length - 1;
};

/** `#[…]` (outer) or `#![…]` (inner) starting at `index`: the index of its `[`, or undefined. */
const attributeBracket = (
  tokens: readonly Token[],
  index: number,
  inner: boolean,
): number | undefined => {
  if (tokens[index]?.text !== "#") return undefined;
  const bracket = inner ? index + 2 : index + 1;
  if (inner && tokens[index + 1]?.text !== "!") return undefined;
  return tokens[bracket]?.text === "[" ? bracket : undefined;
};

type Parsed<T> = { readonly value: T; readonly next: number };

/** Consecutive attributes from `index`. */
const parseAttributes = (
  tokens: readonly Token[],
  index: number,
  inner: boolean,
): Parsed<readonly Attribute[]> => {
  const bracket = attributeBracket(tokens, index, inner);
  if (bracket === undefined) return { value: [], next: index };
  const close = closingIndex(tokens, bracket);
  const attribute: Attribute = {
    tokens: tokens.slice(bracket + 1, close),
    line: tokens[index]?.line ?? 0,
  };
  const rest = parseAttributes(tokens, close + 1, inner);
  return { value: [attribute, ...rest.value], next: rest.next };
};

/** The item keyword: `fn` when the header mentions it (`pub const unsafe fn`), else the first known keyword. */
const itemKeyword = (header: readonly Token[]): string | undefined => {
  const words = header.map((t) => t.text);
  if (words.includes("fn")) return "fn";
  const macro = words.findIndex((w, i) => isIdentStart(w[0] ?? "") && words[i + 1] === "!");
  const keyword = words.find((w) => KEYWORDS.has(w));
  if (macro >= 0 && (keyword === undefined || words.indexOf(keyword) > macro)) return "macro_rules";
  return keyword;
};

/** The tokens before an item's body (`{`), its terminator (`;`) or its initializer (`=`). */
const headerOf = (tokens: readonly Token[]): readonly Token[] => {
  const end = tokens.findIndex((t) => t.text === "{" || t.text === ";" || t.text === "=");
  return end < 0 ? tokens : tokens.slice(0, end);
};

/** The tokens of one item starting at `index` (after its attributes). */
const parseItemTokens = (
  tokens: readonly Token[],
  index: number,
): Parsed<Omit<Item, "attributes">> => {
  const keyword = itemKeyword(headerOf(tokens.slice(index)));
  const braceEnded = keyword !== undefined && BRACE_ENDED.has(keyword);
  const scan = (i: number): Parsed<Omit<Item, "attributes">> => {
    const token = tokens[i];
    if (token === undefined)
      return { value: { tokens: tokens.slice(index), body: undefined }, next: i };
    if (token.text === ";")
      return { value: { tokens: tokens.slice(index, i + 1), body: undefined }, next: i + 1 };
    if (OPENERS.get(token.text) === undefined) return scan(i + 1);
    const close = closingIndex(tokens, i);
    if (token.text === "{" && braceEnded) {
      return {
        value: { tokens: tokens.slice(index, close + 1), body: tokens.slice(i + 1, close) },
        next: close + 1,
      };
    }
    return scan(close + 1);
  };
  return scan(index);
};

/** Splits a scope (a file, or the inside of `mod` / `impl` / `trait`) into its items. */
const parseItems = (tokens: readonly Token[], index = 0): readonly Item[] => {
  if (index >= tokens.length) return [];
  const attributes = parseAttributes(tokens, index, false);
  const item = parseItemTokens(tokens, attributes.next);
  const next = Math.max(item.next, attributes.next + 1);
  return [{ attributes: attributes.value, ...item.value }, ...parseItems(tokens, next)];
};

/** Splits a struct / enum body at top-level commas into fields or variants. */
const splitMembers = (body: readonly Token[]): readonly (readonly Token[])[] => {
  const separators = body
    .map((token, index) => ({ token, index }))
    .filter(({ token, index }) => token.text === "," && isTopLevel(body, index))
    .map(({ index }) => index);
  const bounds = [-1, ...separators, body.length];
  return bounds
    .slice(1)
    .map((end, i) => body.slice((bounds[i] ?? -1) + 1, end))
    .filter((member) => member.length > 0);
};

const isTopLevel = (tokens: readonly Token[], index: number): boolean => {
  const depth = tokens.slice(0, index).reduce((d, t) => {
    if (OPENERS.get(t.text) !== undefined) return d + 1;
    if (t.text === ")" || t.text === "]" || t.text === "}") return d - 1;
    return d;
  }, 0);
  return depth === 0;
};

const sourceText = (source: string, tokens: readonly Token[]): string => {
  const first = tokens[0];
  const last = tokens.at(-1);
  if (first === undefined || last === undefined) return "";
  return source.slice(first.start, last.end);
};

/** The attribute's path, e.g. `napi`, `cfg`, `cfg_attr`, `napi_derive::napi`. */
const attributePath = (attribute: Attribute): string => {
  const stop = attribute.tokens.findIndex((t) => t.text === "(" || t.text === "=");
  return attribute.tokens
    .slice(0, stop < 0 ? attribute.tokens.length : stop)
    .map((t) => t.text)
    .join("");
};

const isNapi = (attribute: Attribute): boolean => {
  const path = attributePath(attribute);
  return path === "napi" || path.endsWith("::napi");
};

/** The tokens inside `cfg( … )` / `cfg_attr( … )`. */
const attributeArguments = (attribute: Attribute): readonly Token[] => {
  const open = attribute.tokens.findIndex((t) => t.text === "(");
  if (open < 0) return [];
  return attribute.tokens.slice(open + 1, closingIndex(attribute.tokens, open));
};

/** `test`, `not(test)`, or `all(…, test, …)`: present only in test builds, or identically on every platform. */
const isTestOnly = (predicate: readonly Token[]): boolean => {
  const text = predicate.map((t) => t.text).join("");
  if (text === "test" || text === "not(test)") return true;
  if (!text.startsWith("all(")) return false;
  const args = splitMembers(predicate.slice(2, -1));
  return args.some((arg) => arg.map((t) => t.text).join("") === "test");
};

/** A non-test `#[cfg(…)]` among the attributes, as a gate. */
const cfgGate = (
  attributes: readonly Attribute[],
  file: string,
  source: string,
): Gate | undefined => {
  const cfg = attributes.find(
    (a) => attributePath(a) === "cfg" && !isTestOnly(attributeArguments(a)),
  );
  if (cfg === undefined) return undefined;
  return { file, line: cfg.line, predicate: sourceText(source, attributeArguments(cfg)) };
};

/** `#[cfg_attr(pred, …napi…)]` with a non-test predicate: #[napi] applied on some platforms only. */
const conditionalNapi = (
  attributes: readonly Attribute[],
  file: string,
  source: string,
): Gate | undefined => {
  const attribute = attributes.find((a) => {
    if (attributePath(a) !== "cfg_attr") return false;
    const [predicate = [], ...applied] = splitMembers(attributeArguments(a));
    return (
      !isTestOnly(predicate) && applied.some((tokens) => tokens.some((t) => t.text === "napi"))
    );
  });
  if (attribute === undefined) return undefined;
  const [predicate = []] = splitMembers(attributeArguments(attribute));
  return { file, line: attribute.line, predicate: sourceText(source, predicate) };
};

const itemName = (item: Item): string => {
  const header = headerOf(item.tokens);
  const keywordIndex = header.findIndex((t) => KEYWORDS.has(t.text));
  const name = header[keywordIndex + 1]?.text;
  return name === undefined || keywordIndex < 0 ? "<item>" : name;
};

const violation = (file: string, line: number, what: string, gate: Gate): Violation => ({
  file,
  line,
  message: `${what} is gated by #[cfg(${gate.predicate})] (${gate.file}:${gate.line}). ${WHY} See ${RULE}.`,
});

type Scope = {
  readonly file: string;
  readonly source: string;
  readonly gate: Gate | undefined;
  readonly read: ReadFile;
};

/** Fields of a `#[napi]` struct (exported ones: all for `napi(object)`, `pub` ones for classes) or enum variants. */
const memberViolations = (item: Item, napi: Attribute, scope: Scope): readonly Violation[] => {
  if (item.body === undefined) return [];
  const keyword = itemKeyword(headerOf(item.tokens));
  if (keyword !== "struct" && keyword !== "enum") return [];
  const isObject = napi.tokens.some((t) => t.text === "object");
  return splitMembers(item.body).flatMap((member) => {
    const attributes = parseAttributes(member, 0, false);
    const rest = member.slice(attributes.next);
    const exported = keyword === "enum" || isObject || rest[0]?.text === "pub";
    const gate = cfgGate(attributes.value, scope.file, scope.source);
    if (!exported || gate === undefined) return [];
    const name =
      rest.find((t) => t.text !== "pub" && isIdentStart(t.text[0] ?? ""))?.text ?? "<member>";
    return [
      violation(
        scope.file,
        gate.line,
        `#[napi] ${keyword} member \`${itemName(item)}.${name}\``,
        gate,
      ),
    ];
  });
};

/** The file a `mod name;` declaration in `file` loads: `#[path]`, then `name.rs`, then `name/mod.rs`. */
const moduleFile = (
  file: string,
  name: string,
  attributes: readonly Attribute[],
  read: ReadFile,
): string | undefined => {
  const pathAttribute = attributes.find((a) => attributePath(a) === "path");
  const explicit = pathAttribute?.tokens.at(-1)?.text.replace(/^"|"$/g, "");
  if (explicit !== undefined) return join(dirname(file), explicit);
  const owner = basename(file);
  const dir =
    owner === "lib.rs" || owner === "main.rs" || owner === "mod.rs"
      ? dirname(file)
      : join(dirname(file), basename(file, ".rs"));
  return [join(dir, `${name}.rs`), join(dir, name, "mod.rs")].find(
    (candidate) => read(candidate) !== undefined,
  );
};

const itemViolations = (item: Item, scope: Scope): readonly Violation[] => {
  const own = cfgGate(item.attributes, scope.file, scope.source);
  const gate = scope.gate ?? own;
  const napi = item.attributes.find(isNapi);
  const keyword = itemKeyword(headerOf(item.tokens));
  const what = `#[napi] ${keyword ?? "item"} \`${itemName(item)}\``;
  const conditional = conditionalNapi(item.attributes, scope.file, scope.source);
  const direct: readonly Violation[] = [
    ...(napi !== undefined && gate !== undefined
      ? [violation(scope.file, napi.line, what, gate)]
      : []),
    ...(conditional !== undefined
      ? [
          violation(
            scope.file,
            conditional.line,
            `#[cfg_attr(…, napi)] on \`${itemName(item)}\``,
            conditional,
          ),
        ]
      : []),
    ...(napi !== undefined && gate === undefined ? memberViolations(item, napi, scope) : []),
  ];
  return [...direct, ...nestedViolations(item, keyword, { ...scope, gate })];
};

/** Items of an inline `mod` / `impl` / `trait` body, or of the file a `mod name;` declaration loads. */
const nestedViolations = (
  item: Item,
  keyword: string | undefined,
  scope: Scope,
): readonly Violation[] => {
  if (keyword !== "mod" && keyword !== "impl" && keyword !== "trait") return [];
  if (item.body !== undefined) return scopeViolations(item.body, scope);
  if (keyword !== "mod") return [];
  const file = moduleFile(scope.file, itemName(item), item.attributes, scope.read);
  const source = file === undefined ? undefined : scope.read(file);
  if (file === undefined || source === undefined) return [];
  return scopeViolations(tokenize(source), { ...scope, file, source });
};

/** A scope's inner `#![cfg(…)]` gates everything in it. */
const scopeViolations = (tokens: readonly Token[], scope: Scope): readonly Violation[] => {
  const inner = parseAttributes(tokens, 0, true);
  const gate = scope.gate ?? cfgGate(inner.value, scope.file, scope.source);
  return parseItems(tokens, inner.next).flatMap((item) => itemViolations(item, { ...scope, gate }));
};

const readFromDisk: ReadFile = (path) =>
  existsSync(path) ? readFileSync(path, "utf8") : undefined;

/** Every violation in the crate whose root module is `<srcDir>/lib.rs`, following `mod` declarations. */
export const checkNapiCfg = (
  srcDir: string,
  read: ReadFile = readFromDisk,
): readonly Violation[] => {
  const file = join(srcDir, "lib.rs");
  const source = read(file);
  if (source === undefined) throw new Error(`check-napi-cfg: ${file} not found`);
  return scopeViolations(tokenize(source), { file, source, gate: undefined, read });
};

const report = (violation: Violation, annotate: boolean): string =>
  annotate
    ? `::error file=${violation.file},line=${violation.line}::${violation.message}`
    : `${violation.file}:${violation.line}: ${violation.message}`;

const main = (): number => {
  const here = dirname(fileURLToPath(import.meta.url));
  const srcDir = resolve(process.argv[2] ?? join(here, "../../packages/native/src"));
  const violations = checkNapiCfg(srcDir);
  const annotate = process.env.GITHUB_ACTIONS === "true";
  for (const v of violations) process.stderr.write(`${report(v, annotate)}\n`);
  if (violations.length > 0) return 1;
  process.stdout.write(`check-napi-cfg: no cfg-gated #[napi] export in ${srcDir}\n`);
  return 0;
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
