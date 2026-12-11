import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

  it("exits 1 and names the file and line of each violation", () => {
    const dir = crate('#[cfg(target_os = "macos")]\n#[napi]\npub fn f() {}');
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${join(dir, "lib.rs")}:2`);
    expect(result.stderr).toContain("native-napi-exports");
  });
});
