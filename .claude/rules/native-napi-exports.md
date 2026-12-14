---
paths:
  - "packages/native/src/**"
  - "scripts/native-typings/**"
---

# `#[napi]` exports are never cfg-gated

Every `#[napi]` export in `packages/native/src` must exist on every platform. That covers fns, structs, impls, methods, `#[napi(object)]` fields, `pub` fields of `#[napi]` classes (named or tuple fields) and `#[napi]` enum variants.

So none of these may sit behind **any non-test cfg** — not only `target_os`, but also `debug_assertions`, `feature = "…"`, `unix` / `windows` and the like:

- an `#[cfg(…)]` on the item itself, or a `#[cfg_attr(…, cfg(…))]` at any nesting depth (it gates just like `cfg`);
- an enclosing `#[cfg(…)]` / `#![cfg(…)]` (or `cfg_attr(…, cfg(…))`) `mod` or `impl`;
- `#[cfg_attr(…, napi)]`;
- a `mod x;` with `#[cfg_attr(…, path = "…")]`: both that file and the fallback (`x.rs`, `x/mod.rs` or `#[path]`) are only used on some cfgs.

## Why

CI generates `packages/native/native.d.ts` from a **single Linux build** (the Native Typings job, #223). An export whose cfg can be false in that build is missing from it, or differs from what ships: `target_os = "macos"` / `"windows"` is false on Linux, `debug_assertions` depends on the profile, `feature = "…"` on the features that build enables. Its entry in the committed d.ts would then go stale unnoticed. And if the d.ts was regenerated on macOS, CI would fail with a "stale typings" diff that cannot be fixed on Linux. Telling "can differ" from "cannot" per predicate is not worth the risk, so the checker rejects every non-test cfg.

## What to write instead

Keep the export unconditional and put the platform difference inside it:

```rust
// Good — the export exists everywhere; the body differs per platform
#[napi]
pub fn platform() -> String {
    #[cfg(target_os = "macos")]
    return "macos".into();
    #[cfg(target_os = "windows")]
    return "windows".into();
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    return "unsupported".into();
}

// Bad — missing from the Linux-generated typings
#[cfg(target_os = "macos")]
#[napi]
pub fn syphon_only() {}
```

The following are fine:

- cfg inside function bodies;
- cfg on private fields of a `#[napi]` class;
- cfg on non-`#[napi]` items (type aliases, helpers, platform modules without `#[napi]` items);
- `cfg_attr(…, allow(…))`.

Test-only cfgs (`test`, `not(test)`, `all(test, …)`) are allowed too, because test builds never produce the typings. A `cfg_attr(pred, cfg(c))` is allowed only when both `pred` and `c` are test-only.

## Enforcement

`pnpm lint` (so the Lint & Typecheck CI job) and the Native Typings CI job run `scripts/native-typings/check-napi-cfg.mts`. The pre-commit hook does not. It tokenizes `packages/native/src`, following `mod` declarations from `lib.rs` (`x.rs`, `x/mod.rs`, `#[path]`, `cfg_attr(…, path)`, and `mod b;` inside an inline `mod a { … }` under `a/`), and fails with `file:line` for every gated export.

It fails closed when it cannot see the code:

- a `mod x;` whose file it cannot resolve;
- a file it cannot lex (unterminated string, raw string, char or block comment) or whose `(` / `[` / `{` do not balance;
- an item it cannot classify: no known keyword (`fn`, `mod`, `impl`, `struct`, `const`, …) and not a macro, such as `foo { x }`;
- a `const` / `static` initialiser that mentions `napi` (`const _: () = { #[napi] fn f() {} };`). It does not walk initialisers;
- a macro invocation or definition at item level whose tokens mention `napi`, in any delimiter form (`cfg_if! { … #[napi] … }`, `my_macro!(#[napi] pub fn f() {});`, `my_macro![…];`, `macro_rules! gen { … }`). The checker does not expand macros, so it cannot tell whether what they generate is cfg-gated. Write `#[napi]` items directly instead.

It does not look inside function bodies, so a macro there that defines a `#[napi]` item is not seen; don't do that.
