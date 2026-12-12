import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, onTestFinished } from "vitest";

import { checkNapiCfg, tokenize } from "./check-napi-cfg.mts";

import type { Violation } from "./check-napi-cfg.mts";

const checker = fileURLToPath(new URL("./check-napi-cfg.mts", import.meta.url));
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

/** Runs the checker over an in-memory crate whose entry point is `lib.rs`. */
const check = (files: Readonly<Record<string, string>>): readonly Violation[] =>
  checkNapiCfg("src", (path) => files[path]);

const lines = (violations: readonly Violation[]): readonly string[] =>
  violations.map((v) => `${v.file}:${v.line}`);

describe("tokenize", () => {
  it("skips comments, strings, raw strings and char literals", () => {
    const source = [
      "// #[cfg(x)] #[napi] fn a() {}",
      "/* nested /* #[napi] */ still comment */",
      'const S: &str = "#[cfg(x)] { #[napi] fn b() }";',
      'const R: &str = r#"#[napi] "quoted" {"#;',
      "const C: char = '{';",
      "fn lifetime<'a>(x: &'a str) -> &'a str { x }",
    ].join("\n");
    const texts = tokenize(source).map((t) => t.text);
    expect(texts).not.toContain("napi");
    expect(texts.filter((t) => t === "{").length).toBe(texts.filter((t) => t === "}").length);
  });

  it("records the line of each token", () => {
    const tokens = tokenize("fn a() {}\n\n#[napi]\nfn b() {}");
    expect(tokens.find((t) => t.text === "napi")?.line).toBe(3);
  });
});

describe("checkNapiCfg", () => {
  it("passes unconditional #[napi] exports and platform code kept out of them", () => {
    const lib = [
      '#[cfg_attr(not(target_os = "macos"), allow(dead_code))]',
      "mod helper;",
      '#[cfg(target_os = "macos")]',
      "mod mac;",
      '#[cfg(any(target_os = "macos", target_os = "windows"))]',
      "type Phase = u8;",
      "#[napi(object)]",
      "pub struct Info { pub name: String }",
      "#[napi]",
      "pub struct Sender {",
      '  #[cfg(target_os = "macos")]',
      "  inner: Option<u8>,",
      "}",
      "#[napi]",
      "impl Sender {",
      "  #[napi(constructor)]",
      '  pub fn new() -> Self { Sender { #[cfg(target_os = "macos")] inner: None } }',
      "  #[napi]",
      '  #[cfg_attr(not(target_os = "macos"), allow(unused_variables))]',
      "  pub fn send(&self, x: u32) {",
      '    #[cfg(target_os = "macos")]',
      "    { let _ = x; }",
      "  }",
      "}",
      "#[napi]",
      "pub fn platform() -> String { String::new() }",
      "#[cfg(test)]",
      "mod tests {",
      "  #[napi]",
      "  fn only_in_tests() {}",
      "}",
    ].join("\n");
    const violations = check({
      "src/lib.rs": lib,
      "src/helper.rs": "pub fn h() {}",
      "src/mac.rs": "pub fn native() {}",
    });
    expect(violations).toEqual([]);
  });

  it("flags cfg(target_os) on a #[napi] fn", () => {
    const violations = check({
      "src/lib.rs": 'fn a() {}\n#[cfg(target_os = "macos")]\n#[napi]\npub fn mac_only() {}',
    });
    expect(lines(violations)).toEqual(["src/lib.rs:3"]);
    expect(violations[0]?.message).toContain("mac_only");
    expect(violations[0]?.message).toContain('target_os = "macos"');
  });

  it("flags a cfg on a #[napi] struct", () => {
    const violations = check({
      "src/lib.rs": '#[napi]\n#[cfg(target_os = "windows")]\npub struct Win {}',
    });
    expect(lines(violations)).toEqual(["src/lib.rs:1"]);
  });

  it("flags a cfg on a #[napi] impl block", () => {
    const violations = check({
      "src/lib.rs": [
        "#[napi]",
        "pub struct S {}",
        '#[cfg(target_os = "macos")]',
        "#[napi]",
        "impl S {",
        "  #[napi]",
        "  pub fn m(&self) {}",
        "}",
      ].join("\n"),
    });
    expect(lines(violations)).toEqual(["src/lib.rs:4", "src/lib.rs:6"]);
  });

  it("flags a cfg on a method inside a #[napi] impl", () => {
    const violations = check({
      "src/lib.rs": [
        "#[napi]",
        "impl S {",
        "  #[napi]",
        "  pub fn everywhere(&self) {}",
        '  #[cfg(target_os = "macos")]',
        "  #[napi]",
        "  pub fn mac_only(&self) {}",
        "}",
      ].join("\n"),
    });
    expect(lines(violations)).toEqual(["src/lib.rs:6"]);
  });

  it("flags #[napi] items inside a cfg-gated inline mod", () => {
    const violations = check({
      "src/lib.rs": '#[cfg(target_os = "macos")]\nmod mac {\n  #[napi]\n  pub fn f() {}\n}',
    });
    expect(lines(violations)).toEqual(["src/lib.rs:3"]);
    expect(violations[0]?.message).toContain("src/lib.rs:1");
  });

  it("flags #[napi] items in the file of a cfg-gated `mod x;` declaration", () => {
    const violations = check({
      "src/lib.rs": '#[cfg(target_os = "macos")]\nmod mac;',
      "src/mac.rs": "pub fn plain() {}\n#[napi]\npub fn exported() {}",
    });
    expect(lines(violations)).toEqual(["src/mac.rs:2"]);
  });

  it("follows `mod x;` into x/mod.rs and honours its inner #![cfg]", () => {
    const violations = check({
      "src/lib.rs": "mod win;",
      "src/win/mod.rs": '#![cfg(target_os = "windows")]\nmod receiver;',
      "src/win/receiver.rs": "#[napi]\npub fn recv() {}",
    });
    expect(lines(violations)).toEqual(["src/win/receiver.rs:1"]);
  });

  it("flags cfg_attr that applies #[napi] on one platform only", () => {
    const violations = check({
      "src/lib.rs": '#[cfg_attr(target_os = "macos", napi)]\npub fn maybe() {}',
    });
    expect(lines(violations)).toEqual(["src/lib.rs:1"]);
  });

  it("sees a cfg separated from #[napi] by doc comments and other attributes", () => {
    const violations = check({
      "src/lib.rs": [
        '#[cfg(target_os = "macos")]',
        "/// Docs.",
        "#[allow(clippy::too_many_arguments)]",
        '#[doc = "more"]',
        "#[napi]",
        "pub fn f() {}",
      ].join("\n"),
    });
    expect(lines(violations)).toEqual(["src/lib.rs:5"]);
  });

  it("allows test-only cfgs", () => {
    const violations = check({
      "src/lib.rs": [
        "#[cfg(test)]",
        "#[napi]",
        "pub fn a() {}",
        "#[cfg(not(test))]",
        "#[napi]",
        "pub fn b() {}",
        '#[cfg(all(test, target_os = "macos"))]',
        "#[napi]",
        "pub fn c() {}",
      ].join("\n"),
    });
    expect(violations).toEqual([]);
  });

  it("flags a cfg on an exported field, not on a private one", () => {
    const violations = check({
      "src/lib.rs": [
        "#[napi]",
        "pub struct Class {",
        '  #[cfg(target_os = "macos")]',
        "  private: u8,",
        '  #[cfg(target_os = "macos")]',
        "  pub exported: u8,",
        "}",
        "#[napi(object)]",
        "pub struct Obj {",
        '  #[cfg(target_os = "windows")]',
        "  field: u8,",
        "}",
      ].join("\n"),
    });
    expect(lines(violations)).toEqual(["src/lib.rs:5", "src/lib.rs:10"]);
  });

  it("flags a cfg on a variant of a #[napi] enum", () => {
    const violations = check({
      "src/lib.rs": '#[napi]\npub enum Kind {\n  A,\n  #[cfg(target_os = "macos")]\n  B,\n}',
    });
    expect(lines(violations)).toEqual(["src/lib.rs:4"]);
  });

  it("keeps item boundaries when attributes use identifiers like `constructor`", () => {
    const violations = check({
      "src/lib.rs": [
        "#[napi]",
        "impl S {",
        "  #[napi(constructor)]",
        "  pub fn new() -> Self { S {} }",
        '  #[napi(js_name = "toString")]',
        "  pub fn to_string(&self) -> String { String::new() }",
        "}",
        '#[cfg(target_os = "macos")]',
        "#[napi]",
        "pub fn after() {}",
      ].join("\n"),
    });
    expect(lines(violations)).toEqual(["src/lib.rs:9"]);
  });

  it("passes the real packages/native sources", () => {
    expect(checkNapiCfg(join(repoRoot, "packages/native/src"))).toEqual([]);
  });

  it("reaches every .rs file of the real packages/native sources", () => {
    const srcDir = join(repoRoot, "packages/native/src");
    const reached = new Set<string>();
    checkNapiCfg(srcDir, (path) => {
      if (!existsSync(path)) return undefined;
      reached.add(relative(srcDir, path));
      return readFileSync(path, "utf8");
    });
    const onDisk = readdirSync(srcDir, { recursive: true, encoding: "utf8" }).filter((p) =>
      p.endsWith(".rs"),
    );
    expect([...reached].toSorted()).toEqual(onDisk.toSorted());
  });
});

describe("checkNapiCfg fails closed", () => {
  it("reports a `mod x;` whose file does not exist", () => {
    const violations = check({
      "src/lib.rs": '#[napi]\npub fn f() {}\n#[cfg(target_os = "macos")]\nmod gone;',
    });
    expect(lines(violations)).toEqual(["src/lib.rs:4"]);
    expect(violations[0]?.message).toContain("could not resolve `mod gone;`");
  });

  it("follows #[cfg_attr(pred, path = …)] and treats the module as cfg-gated", () => {
    const violations = check({
      "src/lib.rs": '#[cfg_attr(target_os = "macos", path = "platform/mac_impl.rs")]\nmod imp;',
      "src/platform/mac_impl.rs": "#[napi]\npub fn f() {}",
    });
    expect(lines(violations)).toEqual(["src/platform/mac_impl.rs:1"]);
    expect(violations[0]?.message).toContain('target_os = "macos"');
  });

  it('follows #[path = r"…"] raw-string paths', () => {
    const violations = check({
      "src/lib.rs": '#[cfg(target_os = "macos")]\n#[path = r"other.rs"]\nmod imp;',
      "src/other.rs": "#[napi]\npub fn f() {}",
    });
    expect(lines(violations)).toEqual(["src/other.rs:1"]);
  });

  it("resolves `mod b;` inside an inline `mod a { … }` relative to a/", () => {
    const violations = check({
      "src/lib.rs": '#[cfg(target_os = "macos")]\nmod a {\n  mod b;\n}',
      "src/a/b.rs": "#[napi]\npub fn f() {}",
    });
    expect(lines(violations)).toEqual(["src/a/b.rs:1"]);
  });

  it("resolves inline-mod children of a non-mod.rs file under <stem>/a/", () => {
    const violations = check({
      "src/lib.rs": "mod outer;",
      "src/outer.rs": '#[cfg(target_os = "macos")]\nmod a {\n  mod b;\n}',
      "src/outer/a/b.rs": "#[napi]\npub fn f() {}",
    });
    expect(lines(violations)).toEqual(["src/outer/a/b.rs:1"]);
  });

  it("keeps lexing after a non-BMP char literal", () => {
    const violations = check({
      "src/lib.rs": [
        "const C: [char; 2] = ['😀','{'];",
        '#[cfg(target_os = "macos")]',
        "#[napi]",
        "pub fn f() {}",
      ].join("\n"),
    });
    expect(lines(violations)).toEqual(["src/lib.rs:3"]);
  });

  it("reports unbalanced delimiters instead of walking a giant item", () => {
    const violations = check({
      "src/lib.rs": 'fn broken() {\n#[cfg(target_os = "macos")]\n#[napi]\npub fn f() {}',
    });
    expect(lines(violations)).toEqual(["src/lib.rs:1"]);
    expect(violations[0]?.message).toContain("unclosed `{`");
  });

  it("reports a mismatched closing delimiter", () => {
    const violations = check({ "src/lib.rs": "fn a() { (] }" });
    expect(lines(violations)).toEqual(["src/lib.rs:1"]);
    expect(violations[0]?.message).toContain("`]`");
  });

  it("reports an unterminated string literal", () => {
    const violations = check({ "src/lib.rs": 'const S: &str = "open;\n#[napi]\npub fn f() {}' });
    expect(lines(violations)).toEqual(["src/lib.rs:1"]);
    expect(violations[0]?.message).toContain("unterminated");
  });

  it("flags a macro invocation whose tokens contain napi (cfg_if!)", () => {
    const violations = check({
      "src/lib.rs": [
        "cfg_if::cfg_if! {",
        '  if #[cfg(target_os = "macos")] {',
        "    #[napi]",
        "    pub fn f() {}",
        "  }",
        "}",
      ].join("\n"),
    });
    expect(lines(violations)).toEqual(["src/lib.rs:1"]);
    expect(violations[0]?.message).toContain("macro");
  });

  it("flags a cfg-gated macro invocation that expands to #[napi]", () => {
    const violations = check({
      "src/lib.rs": '#[cfg(target_os = "macos")]\nmy_macro! {\n  #[napi]\n  pub fn f() {}\n}',
    });
    expect(lines(violations)).toEqual(["src/lib.rs:2"]);
  });

  it.each([
    ["parentheses", "my_macro!(#[napi] pub fn f() {});"],
    ["brackets", "my_macro![#[napi] pub fn f() {}];"],
  ])("flags a macro invocation in %s that expands to #[napi] fn", (_form, invocation) => {
    const violations = check({
      "src/lib.rs": `#[cfg(target_os = "macos")]\n${invocation}`,
    });
    expect(lines(violations)).toEqual(["src/lib.rs:2"]);
  });

  it("still reads `fn` headers with `!` as fns, and flags macro_rules! that mention napi", () => {
    const violations = check({
      "src/lib.rs": [
        "#[napi]",
        "pub const unsafe fn a() {}",
        "#[napi]",
        "pub fn never() -> ! { loop {} }",
        "macro_rules! gen {",
        "  () => { #[napi] pub fn g() {} };",
        "}",
      ].join("\n"),
    });
    expect(lines(violations)).toEqual(["src/lib.rs:5"]);
  });

  it("treats the fallback file of a cfg_attr(pred, path) module as gated by pred", () => {
    const violations = check({
      "src/lib.rs": '#[cfg_attr(target_os = "macos", path = "mac_impl.rs")]\nmod imp;',
      "src/mac_impl.rs": "pub fn plain() {}",
      "src/imp.rs": "#[napi]\npub fn f() {}",
    });
    expect(lines(violations)).toEqual(["src/imp.rs:1"]);
  });

  it("rejects debug_assertions and feature cfgs too, and says why", () => {
    const violations = check({
      "src/lib.rs": [
        "#[cfg(debug_assertions)]",
        "#[napi]",
        "pub fn a() {}",
        '#[cfg(feature = "extra")]',
        "#[napi]",
        "pub fn b() {}",
      ].join("\n"),
    });
    expect(lines(violations)).toEqual(["src/lib.rs:2", "src/lib.rs:5"]);
    expect(violations[0]?.message).toContain("Any non-test cfg");
  });
});

describe("checkNapiCfg closes the #278 bypasses", () => {
  const gatedFn = ['#[cfg(target_os = "macos")]', "#[napi]", "pub fn f() {}"];

  it.each([
    ["an impl with a const-generic argument", "impl Foo<{ N }> for Bar {}"],
    ["a fn returning a const-generic type", "fn g<const N: usize>() -> A<{ N }> { A }"],
    ["a where clause with a closure bound", "fn h<F>(f: F) where F: Fn() -> u8 { f(); }"],
  ])("keeps item boundaries after %s", (_what, item) => {
    const violations = check({ "src/lib.rs": [item, ...gatedFn].join("\n") });
    expect(lines(violations)).toEqual(["src/lib.rs:3"]);
  });

  it("reports an item it cannot classify instead of swallowing what follows", () => {
    const violations = check({ "src/lib.rs": ["foo { x }", ...gatedFn].join("\n") });
    expect(lines(violations)).toEqual(["src/lib.rs:1", "src/lib.rs:3"]);
    expect(violations[0]?.message).toContain("could not classify");
  });

  it("treats cfg_attr(pred, cfg(…)) on an item as a gate", () => {
    const violations = check({
      "src/lib.rs": "#[cfg_attr(windows, cfg(any()))]\n#[napi]\npub fn f() {}",
    });
    expect(lines(violations)).toEqual(["src/lib.rs:2"]);
    expect(violations[0]?.message).toContain("#[cfg_attr(windows, cfg(any()))]");
  });

  it("treats cfg_attr(pred, cfg(…)) on a mod as a gate", () => {
    const violations = check({
      "src/lib.rs": "#[cfg_attr(windows, cfg(any()))]\nmod a {\n  #[napi]\n  pub fn f() {}\n}",
    });
    expect(lines(violations)).toEqual(["src/lib.rs:3"]);
  });

  it("treats an inner #![cfg_attr(pred, cfg(…))] as a gate on the file", () => {
    const violations = check({
      "src/lib.rs": "mod a;",
      "src/a.rs": "#![cfg_attr(windows, cfg(any()))]\n#[napi]\npub fn f() {}",
    });
    expect(lines(violations)).toEqual(["src/a.rs:2"]);
  });

  it("allows cfg_attr(test, cfg(test))", () => {
    expect(check({ "src/lib.rs": "#[cfg_attr(test, cfg(test))]\n#[napi]\npub fn f() {}" })).toEqual(
      [],
    );
  });

  it("flags a cfg on an exported tuple-struct field, not on a private one", () => {
    const violations = check({
      "src/lib.rs": [
        "#[napi]",
        "pub struct T(",
        '  #[cfg(target_os = "macos")] pub u32,',
        '  #[cfg(target_os = "macos")] u8,',
        ");",
      ].join("\n"),
    });
    expect(lines(violations)).toEqual(["src/lib.rs:3"]);
    expect(violations[0]?.message).toContain("`T.0`");
  });

  it.each([["pub(crate)"], ["pub(in crate)"], ["pub(crate) struct T<U: Into<u8>>"]])(
    "finds the tuple fields after `struct`, not the `(` of %s",
    (vis) => {
      const head = vis.includes("struct") ? vis : `${vis} struct T`;
      const violations = check({
        "src/lib.rs": ["#[napi]", `${head}(`, "  #[cfg(unix)] pub u32,", ");"].join("\n"),
      });
      expect(lines(violations)).toEqual(["src/lib.rs:3"]);
      expect(violations[0]?.message).toContain("`T.0`");
    },
  );

  it("treats a cfg nested in cfg_attr(…, cfg_attr(…, cfg(…))) as a gate", () => {
    const violations = check({
      "src/lib.rs": "#[cfg_attr(all(), cfg_attr(windows, cfg(any())))]\n#[napi]\npub fn f() {}",
    });
    expect(lines(violations)).toEqual(["src/lib.rs:2"]);
  });

  it.each([
    ["const", "const F: fn() -> u8 = || { 1 };"],
    ["static", "static F: fn(u8) -> bool = |x| { x > 0 };"],
    ["static mut", "static mut G: fn() = || {};"],
  ])("reads a %s with a fn-pointer type as that item, not as a fn", (_kind, item) => {
    expect(check({ "src/lib.rs": [item, "#[napi]", "pub fn ok() {}"].join("\n") })).toEqual([]);
  });

  it("reports a fn-pointer const whose initialiser hides a #[napi] fn", () => {
    const violations = check({ "src/lib.rs": "const _: fn() = { #[napi] fn inner() {} inner };" });
    expect(lines(violations)).toEqual(["src/lib.rs:1"]);
    expect(violations[0]?.message).toContain("initialiser");
  });

  it("passes a #[napi] unit struct, which has no fields to inspect", () => {
    expect(check({ "src/lib.rs": "#[napi]\npub struct Unit;" })).toEqual([]);
  });

  it.each([
    ["const", "const _: () = { #[napi] fn inner() {} };"],
    ["static", "static S: () = { #[napi] fn inner() {} };"],
  ])("reports a %s initialiser that mentions napi", (_kind, item) => {
    const violations = check({ "src/lib.rs": item });
    expect(lines(violations)).toEqual(["src/lib.rs:1"]);
    expect(violations[0]?.message).toContain("initialiser");
  });

  it("does not report a const whose initialiser only has napi in a string", () => {
    expect(check({ "src/lib.rs": 'const NAME: &str = "napi";' })).toEqual([]);
  });

  it("says the fallback file of a cfg_attr(pred, path) module is used when pred is false", () => {
    const violations = check({
      "src/lib.rs": '#[cfg_attr(target_os = "macos", path = "mac_impl.rs")]\nmod imp;',
      "src/mac_impl.rs": "pub fn plain() {}",
      "src/imp.rs": "#[napi]\npub fn f() {}",
    });
    expect(violations[0]?.message).toContain('#[cfg(not(target_os = "macos"))]');
  });

  it("quotes the macro path, not a truncated header, for `name!(…)`", () => {
    const violations = check({ "src/lib.rs": "my_macro!(#[napi] pub fn f() {});" });
    expect(violations[0]?.message).toContain("macro `my_macro!`");
  });

  it.each([
    ["raw string", 'const S: &str = r#"open;'],
    ["char literal", "const C: char = '\\n;"],
    ["block comment", "/* open\nfn a() {}"],
  ])("reports an unterminated %s", (what, source) => {
    const violations = check({ "src/lib.rs": source });
    expect(lines(violations)).toEqual(["src/lib.rs:1"]);
    expect(violations[0]?.message).toContain(`unterminated ${what}`);
  });

  it("reports a stray closing delimiter", () => {
    const violations = check({ "src/lib.rs": "fn a() {}\n}" });
    expect(lines(violations)).toEqual(["src/lib.rs:2"]);
    expect(violations[0]?.message).toContain("unexpected `}`");
  });

  it("reports a missing cfg_attr path target", () => {
    const violations = check({
      "src/lib.rs": '#[cfg_attr(target_os = "macos", path = "gone.rs")]\nmod imp;',
      "src/imp.rs": "pub fn plain() {}",
    });
    expect(lines(violations)).toEqual(["src/lib.rs:2"]);
    expect(violations[0]?.message).toContain("could not resolve `mod imp;` (tried src/gone.rs)");
  });
});

describe("the CLI", () => {
  const crate = (lib: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "napi-cfg-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(dirname(join(dir, "lib.rs")), { recursive: true });
    writeFileSync(join(dir, "lib.rs"), lib);
    return dir;
  };

  const run = (dir: string) =>
    spawnSync(join(repoRoot, "node_modules/.bin/tsx"), [checker, dir], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_ACTIONS: "" },
    });

  it("exits 0 on clean sources", () => {
    const result = run(crate("#[napi]\npub fn f() {}"));
    expect(result.status).toBe(0);
  });

  it("annotates with a file path relative to GITHUB_WORKSPACE", () => {
    const dir = crate('#[cfg(target_os = "macos")]\n#[napi]\npub fn f() {}');
    const result = spawnSync(join(repoRoot, "node_modules/.bin/tsx"), [checker, dir], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_ACTIONS: "true", GITHUB_WORKSPACE: dirname(dir) },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`::error file=${basename(dir)}/lib.rs,line=2::`);
  });

  it("exits 1 and names the file and line of each violation", () => {
    const dir = crate('#[cfg(target_os = "macos")]\n#[napi]\npub fn f() {}');
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${join(dir, "lib.rs")}:2`);
    expect(result.stderr).toContain("native-napi-exports");
  });
});
