import { describe, expect, it } from "vitest";

import { cleanReleaseNotes } from "./clean-release-notes.mts";

const entry = (text: string, sha: string, closes = ""): string =>
  `* ${text} ([${sha}](https://example.test/commit/${sha}))${closes}`;

const body = [
  "<details><summary>native: 0.19.0</summary>",
  "",
  "### Features",
  "",
  entry("**bench:** add Rust criterion benches", "aaa1111"),
  entry("**bench:** add Rust criterion benches", "aaa2222"),
  entry("**native:** define [Symbol.dispose]", "bbb1111"),
  "",
  "",
  "### Bug Fixes",
  "",
  entry("**native,renderer:** report dropped push frames", "ccc1111", ", closes [#220](x)"),
  entry("**native:** reject undersized buffers", "ddd1111"),
  entry("**native:** reject undersized buffers", "ddd2222", ", closes [#155](x)"),
  "</details>",
].join("\n");

describe("cleanReleaseNotes", () => {
  it("drops every entry with the bench scope", () => {
    const out = cleanReleaseNotes(body, { toFeatures: [] });

    expect(out).not.toContain("**bench:**");
  });

  it("keeps one of two entries with the same message, preferring the one that closes an issue", () => {
    const out = cleanReleaseNotes(body, { toFeatures: [] });

    expect(out).not.toContain("ddd1111");
    expect(out).toContain("ddd2222");
  });

  it("keeps the first of two duplicates when neither closes an issue", () => {
    const twice = [
      "### Bug Fixes",
      "",
      entry("**native:** a", "eee1111"),
      entry("**native:** a", "eee2222"),
    ].join("\n");

    const out = cleanReleaseNotes(twice, { toFeatures: [] });

    expect(out).toContain("eee1111");
    expect(out).not.toContain("eee2222");
  });

  it("moves entries matching a toFeatures pattern from Bug Fixes to the end of Features", () => {
    const out = cleanReleaseNotes(body, { toFeatures: ["report dropped push frames"] });
    const features = out.slice(out.indexOf("### Features"), out.indexOf("### Bug Fixes"));
    const fixes = out.slice(out.indexOf("### Bug Fixes"));

    expect(features).toContain("ccc1111");
    expect(fixes).not.toContain("ccc1111");
    expect(features.indexOf("bbb1111")).toBeLessThan(features.indexOf("ccc1111"));
  });

  it("creates a Features section before Bug Fixes when a component has none", () => {
    const fixesOnly = [
      "<details><summary>core: 1.0.0</summary>",
      "",
      "### Bug Fixes",
      "",
      entry("**core:** new api", "fff1111"),
      entry("**core:** a fix", "fff2222"),
      "</details>",
    ].join("\n");

    const out = cleanReleaseNotes(fixesOnly, { toFeatures: ["new api"] });

    expect(out.indexOf("### Features")).toBeGreaterThan(-1);
    expect(out.indexOf("### Features")).toBeLessThan(out.indexOf("### Bug Fixes"));
    expect(out.slice(out.indexOf("### Features"), out.indexOf("### Bug Fixes"))).toContain(
      "fff1111",
    );
  });

  it("removes a section left empty", () => {
    const benchOnly = [
      "### Features",
      "",
      entry("**bench:** x", "ggg1111"),
      "",
      "### Bug Fixes",
      "",
      entry("**core:** y", "ggg2222"),
    ].join("\n");

    const out = cleanReleaseNotes(benchOnly, { toFeatures: [] });

    expect(out).not.toContain("### Features");
    expect(out).toContain("ggg2222");
  });

  it("leaves lines outside entries untouched", () => {
    const out = cleanReleaseNotes(body, { toFeatures: [] });

    expect(out.startsWith("<details><summary>native: 0.19.0</summary>")).toBe(true);
    expect(out.trimEnd().endsWith("</details>")).toBe(true);
  });

  it("is idempotent", () => {
    const once = cleanReleaseNotes(body, { toFeatures: ["report dropped push frames"] });

    expect(cleanReleaseNotes(once, { toFeatures: ["report dropped push frames"] })).toBe(once);
  });
});
