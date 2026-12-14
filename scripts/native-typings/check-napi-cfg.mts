/**
 * Fails when a `#[napi]` export of packages/native can differ between Linux and macOS/Windows (#231).
 *
 * CI generates packages/native/native.d.ts on Linux (#223), so an export behind `#[cfg(target_os = …)]`, or
 * inside a cfg-gated `mod` / `impl`, would be missing from those typings — and a stale or missing entry for it
 * would go unnoticed. Platform differences belong inside function bodies or behind non-`#[napi]` helpers.
 *
 * Usage: `tsx scripts/native-typings/check-napi-cfg.mts [packages/native/src]`
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type Token = {
  readonly text: string;
  readonly line: number;
  /** Offsets into the source, so diagnostics can quote it verbatim. */
  readonly start: number;
  readonly end: number;
};

export type Violation = { readonly file: string; readonly line: number; readonly message: string };

/** Something the lexer or the delimiter check could not make sense of. */
type Problem = { readonly line: number; readonly message: string };

/** Where a cfg that gates an item or a whole scope was written. */
type Gate = {
  readonly file: string;
  readonly line: number;
  /** The gating attribute as quoted in messages, e.g. `cfg(unix)` or `cfg_attr(windows, cfg(any()))`. */
  readonly attribute: string;
};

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
  "Any non-test cfg on a #[napi] export is rejected — target_os, but also debug_assertions, feature, unix and the like. CI generates packages/native/native.d.ts from a single Linux build (#223), so an export whose cfg can be false in that build (another OS, another profile, a feature it does not enable) is missing from or differs in the typings, and nothing shows a diff. Only test cfgs are allowed, because test builds never produce the typings. Keep #[napi] exports unconditional: put the difference inside the function body or behind a non-#[napi] helper.";

const FAIL_CLOSED =
  "The checker fails closed: code it cannot read could hide a cfg-gated #[napi] export.";

const CLOSERS = new Set([")", "]", "}"]);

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
  #commentDepth = 0;
  readonly #tokens: Token[] = [];
  readonly #problems: Problem[] = [];

  constructor(src: string) {
    this.#src = src;
  }

  run(): { readonly tokens: readonly Token[]; readonly problems: readonly Problem[] } {
    while (this.#pos < this.#src.length) this.#step();
    return { tokens: this.#tokens, problems: this.#problems };
  }

  #atEnd(): boolean {
    return this.#pos >= this.#src.length;
  }

  #unterminated(what: string, line: number): void {
    this.#problems.push({ line, message: `unterminated ${what}` });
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
    const line = this.#line;
    this.#commentDepth = 0;
    do {
      this.#stepBlockComment();
    } while (this.#commentDepth > 0 && !this.#atEnd());
    if (this.#commentDepth > 0) this.#unterminated("block comment", line);
  }

  #stepBlockComment(): void {
    if (this.#peek() === "/" && this.#peek(1) === "*") {
      this.#commentDepth += 1;
      return this.#advance(2);
    }
    if (this.#peek() === "*" && this.#peek(1) === "/") {
      this.#commentDepth -= 1;
      return this.#advance(2);
    }
    this.#advance();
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
    if (end < 0) this.#unterminated("raw string literal", line);
    this.#advance((end < 0 ? this.#src.length : end + close.length) - this.#pos);
    this.#emit(start, line);
  }

  #lexString(start: number, line: number): void {
    this.#advance(this.#peek() === '"' ? 1 : 2);
    while (!this.#atEnd() && this.#peek() !== '"') {
      this.#advance(this.#peek() === "\\" ? 2 : 1);
    }
    if (this.#atEnd()) this.#unterminated("string literal", line);
    this.#advance();
    this.#emit(start, line);
  }

  /** UTF-16 units of the code point at `offset`: 2 for a non-BMP char such as `😀`, else 1. */
  #charWidth(offset: number): number {
    const codePoint = this.#src.codePointAt(this.#pos + offset) ?? 0;
    return codePoint > 0xffff ? 2 : 1;
  }

  /** A char literal (`'x'`, `'\n'`, `b'x'`, `'😀'`) or a lifetime (`'a`), which is emitted as `'` plus an identifier. */
  #lexQuote(start: number, line: number): void {
    const quote = this.#peek() === "b" ? 1 : 0;
    const escaped = this.#peek(quote + 1) === "\\";
    const isChar = escaped || this.#peek(quote + 1 + this.#charWidth(quote + 1)) === "'";
    if (!isChar) {
      this.#advance();
      this.#emit(start, line);
      return;
    }
    this.#advance(quote + 1);
    if (escaped) this.#advance(2);
    while (!this.#atEnd() && this.#peek() !== "'") this.#advance();
    if (this.#atEnd()) this.#unterminated("char literal", line);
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

export const tokenize = (source: string): readonly Token[] => new Lexer(source).run().tokens;

/** The first unbalanced `(` / `[` / `{` or stray / mismatched closer, if any. */
const delimiterProblem = (tokens: readonly Token[]): Problem | undefined => {
  const stack: Token[] = [];
  for (const token of tokens) {
    if (OPENERS.has(token.text)) {
      stack.push(token);
      continue;
    }
    if (!CLOSERS.has(token.text)) continue;
    const open = stack.pop();
    if (open === undefined) return { line: token.line, message: `unexpected \`${token.text}\`` };
    if (OPENERS.get(open.text) !== token.text) {
      return {
        line: token.line,
        message: `\`${token.text}\` does not close the \`${open.text}\` opened on line ${open.line}`,
      };
    }
  }
  const unclosed = stack.at(-1);
  if (unclosed === undefined) return undefined;
  return { line: unclosed.line, message: `unclosed \`${unclosed.text}\`` };
};

/** Index of the token closing the group opened at `open`, or the last index when it is unbalanced. */
const closingIndex = (tokens: readonly Token[], open: number): number => {
  const stack: string[] = [];
  for (const [offset, token] of tokens.slice(open).entries()) {
    const closer = OPENERS.get(token.text);
    if (closer !== undefined) stack.push(closer);
    else if (token.text === stack.at(-1)) stack.pop();
    if (stack.length === 0) return open + offset;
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

/**
 * The item keyword. A macro invocation (`name!` before any keyword, whatever its delimiters) is `macro_rules`,
 * since `my_macro!(… fn …)` must not read as a fn. Otherwise `fn` when the header mentions it
 * (`pub const unsafe fn`), else the first known keyword.
 */
const itemKeyword = (header: readonly Token[]): string | undefined => {
  const words = header.map((t) => t.text);
  const macro = words.findIndex((w, i) => isIdentStart(w[0] ?? "") && words[i + 1] === "!");
  const keywordIndex = words.findIndex((w) => KEYWORDS.has(w));
  if (macro >= 0 && (keywordIndex < 0 || keywordIndex > macro)) return "macro_rules";
  if (isTypedBinding(words, keywordIndex)) return words[keywordIndex];
  if (words.includes("fn")) return "fn";
  return words[keywordIndex];
};

/**
 * `const F: fn() -> u8 = …` / `static mut G: fn() = …`: a `:` follows the `const` / `static` before any `fn`, so the
 * `fn` is part of the type. `const fn f()` / `const unsafe fn f()` have no `:` before their `fn`.
 */
const isTypedBinding = (words: readonly string[], keywordIndex: number): boolean => {
  const keyword = words[keywordIndex];
  if (keyword !== "const" && keyword !== "static") return false;
  const fnIndex = words.indexOf("fn", keywordIndex);
  return words.slice(keywordIndex, fnIndex < 0 ? undefined : fnIndex).includes(":");
};

/** The tokens before an item's body (`{`), its terminator (`;`) or its initializer (`=`). */
const headerOf = (tokens: readonly Token[]): readonly Token[] => {
  const end = tokens.findIndex((t) => t.text === "{" || t.text === ";" || t.text === "=");
  return end < 0 ? tokens : tokens.slice(0, end);
};

/**
 * `<…>` depth after `token`: generics in a header (`impl Foo<{ N }>`, `-> A<{ N }>`) may hold a `{ … }` that is
 * not the item's body. `->` is not a closer.
 */
const angleDepth = (depth: number, token: Token, previous: Token | undefined): number => {
  if (token.text === "<") return depth + 1;
  if (token.text === ">" && previous?.text !== "-") return Math.max(0, depth - 1);
  return depth;
};

/** Scans the item that starts at `start` from token `i` to its terminating `;` or (for `braceEnded` items) `}`. */
const scanItem = (
  tokens: readonly Token[],
  start: number,
  i: number,
  braceEnded: boolean,
  angles = 0,
): Parsed<Omit<Item, "attributes">> => {
  const token = tokens[i];
  if (token === undefined)
    return { value: { tokens: tokens.slice(start), body: undefined }, next: i };
  if (token.text === ";")
    return { value: { tokens: tokens.slice(start, i + 1), body: undefined }, next: i + 1 };
  if (!OPENERS.has(token.text))
    return scanItem(tokens, start, i + 1, braceEnded, angleDepth(angles, token, tokens[i - 1]));
  const close = closingIndex(tokens, i);
  if (token.text === "{" && braceEnded && angles === 0) {
    return {
      value: { tokens: tokens.slice(start, close + 1), body: tokens.slice(i + 1, close) },
      next: close + 1,
    };
  }
  return scanItem(tokens, start, close + 1, braceEnded, angles);
};

/**
 * The tokens of one item starting at `index` (after its attributes). An item with no known keyword is cut at its
 * first `{ … }` too, so it is reported on its own instead of swallowing the items after it up to a `;`.
 */
const parseItemTokens = (
  tokens: readonly Token[],
  index: number,
): Parsed<Omit<Item, "attributes">> => {
  const keyword = itemKeyword(headerOf(tokens.slice(index)));
  return scanItem(tokens, index, index, keyword === undefined || BRACE_ENDED.has(keyword));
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

/** `cfg(…)` among the attributes a `cfg_attr(pred, …)` applies: its predicate, or undefined. */
const appliedCfg = (applied: readonly (readonly Token[])[]): readonly Token[] | undefined => {
  const cfg = applied.find((tokens) => tokens[0]?.text === "cfg" && tokens[1]?.text === "(");
  return cfg?.slice(2, -1);
};

/** Whether `cfg(` appears anywhere in the tokens, nested `cfg_attr(…, cfg(…))` included. */
const mentionsCfg = (tokens: readonly Token[]): boolean =>
  tokens.some((t, i) => t.text === "cfg" && tokens[i + 1]?.text === "(");

/**
 * Whether an attribute gates what it is on: a non-test `cfg(…)`, or a `cfg_attr` that applies a `cfg(…)` at any
 * depth (fails closed on nesting). Only the plain `cfg_attr(pred, cfg(c))` with both `pred` and `c` test-only passes.
 */
const isGatingCfg = (attribute: Attribute): boolean => {
  const path = attributePath(attribute);
  if (path === "cfg") return !isTestOnly(attributeArguments(attribute));
  if (path !== "cfg_attr") return false;
  const [predicate = [], ...applied] = splitMembers(attributeArguments(attribute));
  if (!applied.some(mentionsCfg)) return false;
  const cfg = appliedCfg(applied);
  const flat = applied.every((tokens) => !mentionsCfg(tokens) || tokens[0]?.text === "cfg");
  if (cfg === undefined || !flat) return true;
  return !(isTestOnly(predicate) && isTestOnly(cfg));
};

/** A gating `#[cfg(…)]` or `#[cfg_attr(…, cfg(…))]` among the attributes, as a gate. */
const cfgGate = (
  attributes: readonly Attribute[],
  file: string,
  source: string,
): Gate | undefined => {
  const cfg = attributes.find(isGatingCfg);
  if (cfg === undefined) return undefined;
  return { file, line: cfg.line, attribute: sourceText(source, cfg.tokens) };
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
  return { file, line: attribute.line, attribute: sourceText(source, attribute.tokens) };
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
  message: `${what} is gated by #[${gate.attribute}] (${gate.file}:${gate.line}). ${WHY} See ${RULE}.`,
});

type Scope = {
  readonly file: string;
  readonly source: string;
  readonly gate: Gate | undefined;
  readonly read: ReadFile;
  /** Where the files of `mod name;` declarations in this scope live. */
  readonly moduleDir: string;
  /** What `#[path = "…"]` in this scope is relative to. */
  readonly pathBase: string;
};

/** Index of the first `(` after `from` outside `<…>`, skipping over other groups, or -1. */
const parenOutsideAngles = (tokens: readonly Token[], from: number, angles = 0): number => {
  const token = tokens[from];
  if (token === undefined) return -1;
  if (token.text === "(" && angles === 0) return from;
  if (OPENERS.has(token.text))
    return parenOutsideAngles(tokens, closingIndex(tokens, from) + 1, angles);
  return parenOutsideAngles(tokens, from + 1, angleDepth(angles, token, tokens[from - 1]));
};

/**
 * The fields of a tuple struct (`struct T(…);`): the tokens inside the first `( … )` after `struct` outside its
 * generics, so the `(` of `pub(crate)` / `pub(in crate)` is not taken for it.
 */
const tupleFields = (item: Item): readonly Token[] | undefined => {
  const keyword = item.tokens.findIndex((t) => t.text === "struct");
  const open = keyword < 0 ? -1 : parenOutsideAngles(item.tokens, keyword + 1);
  if (open < 0) return undefined;
  return item.tokens.slice(open + 1, closingIndex(item.tokens, open));
};

/** The name a member is reported under: the field or variant name, or the index of a tuple field. */
const memberName = (rest: readonly Token[], index: number, tuple: boolean): string => {
  if (tuple) return `${index}`;
  return rest.find((t) => t.text !== "pub" && isIdentStart(t.text[0] ?? ""))?.text ?? "<member>";
};

/** Fields of a `#[napi]` struct (exported ones: all for `napi(object)`, `pub` ones for classes) or enum variants. */
const memberViolations = (item: Item, napi: Attribute, scope: Scope): readonly Violation[] => {
  const keyword = itemKeyword(headerOf(item.tokens));
  if (keyword !== "struct" && keyword !== "enum") return [];
  const tuple = item.body === undefined && keyword === "struct";
  const members = tuple ? tupleFields(item) : item.body;
  if (members === undefined) return [];
  const isObject = napi.tokens.some((t) => t.text === "object");
  return splitMembers(members).flatMap((member, index) => {
    const attributes = parseAttributes(member, 0, false);
    const rest = member.slice(attributes.next);
    const exported = keyword === "enum" || isObject || rest[0]?.text === "pub";
    const gate = cfgGate(attributes.value, scope.file, scope.source);
    if (!exported || gate === undefined) return [];
    const name = memberName(rest, index, tuple);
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

/** The value of a `"…"` or `r#"…"#` literal token, or undefined for anything else. */
const stringLiteralValue = (text: string): string | undefined =>
  /^r(#*)"(.*)"\1$/s.exec(text)?.[2] ?? /^"(.*)"$/s.exec(text)?.[1];

/** The value of `path = "…"` (an attribute's tokens, or one applied attribute of a cfg_attr). */
const pathValue = (tokens: readonly Token[]): string | undefined => {
  const [key, equals, literal] = tokens;
  if (key?.text !== "path" || equals?.text !== "=" || literal === undefined) return undefined;
  return stringLiteralValue(literal.text);
};

/** A file a `mod name;` declaration may load, and the cfg under which it does (for `cfg_attr(pred, path = …)`). */
type ModuleSource = {
  readonly path: string;
  readonly gate: Gate | undefined;
  /** For a `cfg_attr(pred, path)` source: the cfg under which the fallback file is used instead (`not(pred)`). */
  readonly fallbackGate?: Gate | undefined;
  /** Whether the file owns its directory (lib.rs, mod.rs, or loaded through `#[path]`). */
  readonly ownsDir: boolean;
};

/** `#[cfg_attr(pred, path = "…")]`: loaded only when `pred` holds, so the module counts as gated by it. */
const conditionalSources = (
  attributes: readonly Attribute[],
  scope: Scope,
): readonly ModuleSource[] =>
  attributes.flatMap((attribute) => {
    if (attributePath(attribute) !== "cfg_attr") return [];
    const [predicate = [], ...applied] = splitMembers(attributeArguments(attribute));
    const text = sourceText(scope.source, predicate);
    const gated = !isTestOnly(predicate);
    return applied.flatMap((tokens) => {
      const path = pathValue(tokens);
      if (path === undefined) return [];
      const at = { file: scope.file, line: attribute.line };
      return [
        {
          path: join(scope.pathBase, path),
          gate: gated ? { ...at, attribute: `cfg(${text})` } : undefined,
          fallbackGate: gated ? { ...at, attribute: `cfg(not(${text}))` } : undefined,
          ownsDir: true,
        },
      ];
    });
  });

/** `#[path = "…"]` (plain or raw string). */
const explicitSource = (
  attributes: readonly Attribute[],
  scope: Scope,
): ModuleSource | undefined => {
  const path = attributes.map((a) => pathValue(a.tokens)).find((p): p is string => p !== undefined);
  if (path === undefined) return undefined;
  return { path: join(scope.pathBase, path), gate: undefined, ownsDir: true };
};

const defaultCandidates = (name: string, scope: Scope): readonly ModuleSource[] => [
  { path: join(scope.moduleDir, `${name}.rs`), gate: undefined, ownsDir: false },
  { path: join(scope.moduleDir, name, "mod.rs"), gate: undefined, ownsDir: true },
];

const unresolved = (
  scope: Scope,
  line: number,
  name: string,
  tried: readonly string[],
): Violation => ({
  file: scope.file,
  line,
  message: `check-napi-cfg could not resolve \`mod ${name};\` (tried ${tried.join(", ")}). ${FAIL_CLOSED} Fix the declaration or the path. See ${RULE}.`,
});

/**
 * Every file a `mod name;` declaration can load: `cfg_attr` paths, then `#[path]` or `name.rs` / `name/mod.rs`.
 * With a `cfg_attr(pred, path)`, the fallback file is only used when `pred` fails, so it is gated by `not(pred)`.
 */
const fileModuleViolations = (item: Item, scope: Scope): readonly Violation[] => {
  const name = itemName(item);
  const line = item.tokens[0]?.line ?? 0;
  const conditional = conditionalSources(item.attributes, scope);
  const explicit = explicitSource(item.attributes, scope);
  const candidates = explicit === undefined ? defaultCandidates(name, scope) : [explicit];
  const found = candidates.find((candidate) => scope.read(candidate.path) !== undefined);
  const missingConditional = conditional.filter((source) => scope.read(source.path) === undefined);
  const missing = [
    ...missingConditional.map((source) => unresolved(scope, line, name, [source.path])),
    ...(found === undefined && (explicit !== undefined || conditional.length === 0)
      ? [
          unresolved(
            scope,
            line,
            name,
            candidates.map((c) => c.path),
          ),
        ]
      : []),
  ];
  const fallbackGate = conditional.find(
    (source) => source.fallbackGate !== undefined,
  )?.fallbackGate;
  const sources = [
    ...conditional,
    ...(found === undefined ? [] : [{ ...found, gate: fallbackGate }]),
  ];
  return [...missing, ...sources.flatMap((source) => sourceViolations(source, scope))];
};

const sourceViolations = (source: ModuleSource, scope: Scope): readonly Violation[] => {
  const text = scope.read(source.path);
  if (text === undefined) return [];
  return fileViolations(source.path, text, source.ownsDir, scope.gate ?? source.gate, scope.read);
};

/** `foo! { … }` / `cfg_if! { … }` mentioning `napi`: the checker cannot see what the expansion exports. */
const macroViolations = (
  item: Item,
  keyword: string | undefined,
  scope: Scope,
): readonly Violation[] => {
  if (keyword !== "macro_rules") return [];
  if (!item.tokens.some((t) => t.text === "napi")) return [];
  const bang = item.tokens.findIndex((t) => t.text === "!");
  const header = item.tokens.slice(0, bang < 0 ? item.tokens.length : bang + 1);
  return [
    {
      file: scope.file,
      line: item.tokens[0]?.line ?? 0,
      message: `macro \`${sourceText(scope.source, header)}\` mentions \`napi\`. check-napi-cfg does not expand macros, so it cannot tell whether the #[napi] exports it generates are cfg-gated. ${FAIL_CLOSED} Write #[napi] items directly, outside macros. See ${RULE}.`,
    },
  ];
};

/** An item with no keyword the walker knows that is not a macro: it cannot tell where the item ends. */
const unclassifiedViolations = (
  item: Item,
  keyword: string | undefined,
  scope: Scope,
): readonly Violation[] => {
  if (keyword !== undefined || item.tokens.length === 0) return [];
  return [
    {
      file: scope.file,
      line: item.tokens[0]?.line ?? 0,
      message: `check-napi-cfg could not classify the item \`${sourceText(scope.source, headerOf(item.tokens))}\`. ${FAIL_CLOSED} See ${RULE}.`,
    },
  ];
};

/** A `const` / `static` initialiser mentioning `napi`: the walker does not look inside initialisers. */
const initialiserViolations = (
  item: Item,
  keyword: string | undefined,
  scope: Scope,
): readonly Violation[] => {
  if (keyword !== "const" && keyword !== "static") return [];
  const equals = item.tokens.findIndex((t) => t.text === "=");
  if (equals < 0 || !item.tokens.slice(equals).some((t) => t.text === "napi")) return [];
  return [
    {
      file: scope.file,
      line: item.tokens[0]?.line ?? 0,
      message: `\`${keyword} ${itemName(item)}\` has an initialiser that mentions \`napi\`. check-napi-cfg does not walk const / static initialisers, so it cannot tell whether a #[napi] item inside is cfg-gated. ${FAIL_CLOSED} Write #[napi] items at module level. See ${RULE}.`,
    },
  ];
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
    ...macroViolations(item, keyword, scope),
    ...unclassifiedViolations(item, keyword, scope),
    ...initialiserViolations(item, keyword, scope),
  ];
  return [...direct, ...nestedViolations(item, keyword, { ...scope, gate })];
};

/** An inline `mod a { … }` puts its children's files under `a/`; `impl` / `trait` bodies keep the directory. */
const inlineScope = (item: Item, keyword: string, scope: Scope): Scope => {
  if (keyword !== "mod") return scope;
  const dir = join(scope.moduleDir, itemName(item));
  return { ...scope, moduleDir: dir, pathBase: dir };
};

/** Items of an inline `mod` / `impl` / `trait` body, or of the file a `mod name;` declaration loads. */
const nestedViolations = (
  item: Item,
  keyword: string | undefined,
  scope: Scope,
): readonly Violation[] => {
  if (keyword !== "mod" && keyword !== "impl" && keyword !== "trait") return [];
  if (item.body !== undefined) return scopeViolations(item.body, inlineScope(item, keyword, scope));
  if (keyword !== "mod") return [];
  return fileModuleViolations(item, scope);
};

/** A scope's inner `#![cfg(…)]` gates everything in it. */
const scopeViolations = (tokens: readonly Token[], scope: Scope): readonly Violation[] => {
  const inner = parseAttributes(tokens, 0, true);
  const gate = scope.gate ?? cfgGate(inner.value, scope.file, scope.source);
  return parseItems(tokens, inner.next).flatMap((item) => itemViolations(item, { ...scope, gate }));
};

const unparsable = (file: string, problem: Problem): Violation => ({
  file,
  line: problem.line,
  message: `check-napi-cfg could not parse this file: ${problem.message}. ${FAIL_CLOSED} See ${RULE}.`,
});

/** Lexes `file` and walks its items, or reports why it cannot (an unterminated literal, unbalanced delimiters). */
const fileViolations = (
  file: string,
  source: string,
  ownsDir: boolean,
  gate: Gate | undefined,
  read: ReadFile,
): readonly Violation[] => {
  const { tokens, problems } = new Lexer(source).run();
  const [lexProblem] = problems;
  if (lexProblem !== undefined) return [unparsable(file, lexProblem)];
  const delimiter = delimiterProblem(tokens);
  if (delimiter !== undefined) return [unparsable(file, delimiter)];
  const moduleDir = ownsDir ? dirname(file) : join(dirname(file), basename(file, ".rs"));
  return scopeViolations(tokens, { file, source, gate, read, moduleDir, pathBase: dirname(file) });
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
  return fileViolations(file, source, true, undefined, read);
};

/** `::error` annotations take a path relative to the workspace root. */
const report = (violation: Violation, workspace: string | undefined): string =>
  workspace === undefined
    ? `${violation.file}:${violation.line}: ${violation.message}`
    : `::error file=${relative(workspace, violation.file)},line=${violation.line}::${violation.message}`;

const main = (): number => {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, "../..");
  const srcDir = resolve(process.argv[2] ?? join(repoRoot, "packages/native/src"));
  const violations = checkNapiCfg(srcDir);
  const workspace =
    process.env.GITHUB_ACTIONS === "true" ? (process.env.GITHUB_WORKSPACE ?? repoRoot) : undefined;
  for (const v of violations) process.stderr.write(`${report(v, workspace)}\n`);
  if (violations.length > 0) return 1;
  process.stdout.write(`check-napi-cfg: no cfg-gated #[napi] export in ${srcDir}\n`);
  return 0;
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
