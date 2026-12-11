---
paths:
  - 'packages/native/src/**'
  - 'scripts/native-typings/**'
---

# `#[napi]` exports are never cfg-gated

Every `#[napi]` export in `packages/native/src` must exist on every platform. That covers fns, structs, impls, methods, `#[napi(object)]` fields, `pub` fields of `#[napi]` classes and `#[napi]` enum variants.

So none of these may sit behind a cfg that can differ between Linux and macOS / Windows:
- an `#[cfg(…)]` on the item itself;
- an enclosing `#[cfg(…)]` / `#![cfg(…)]` `mod` or `impl`;
- `#[cfg_attr(…, napi)]`.

## Why

CI generates `packages/native/index.d.ts` on **Linux** (the Native Typings job, #223). An export gated on `target_os = "macos"` / `"windows"` is missing from that expansion. Its entry in the committed d.ts would then go stale unnoticed. And if the d.ts was regenerated on macOS, CI would fail with a "stale typings" diff that cannot be fixed on Linux.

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

Test-only cfgs (`test`, `not(test)`, `all(test, …)`) are allowed too.

## Enforcement

`pnpm lint` and the Native Typings CI job run `scripts/native-typings/check-napi-cfg.mts`. It tokenizes `packages/native/src`, following `mod` declarations from `lib.rs`, and fails with `file:line` for every gated export.
