# Migration guides

Breaking changes and how to move across them, newest first.

## Migration: shared texture binding registry (v0.19+)

### Breaking: `bindSharedTextureReceiver` needs a `{ registry }`

`bindSharedTextureReceiver(sharedTexture)` now requires a second argument. Earlier versions tracked live bindings in a hidden module-level set; that set is now a registry you create and pass in.

```diff
-import { bindSharedTextureReceiver } from "@napolab/texture-bridge-renderer/client";
-const receiver = bindSharedTextureReceiver(sharedTexture);
+import {
+  bindSharedTextureReceiver,
+  createSharedTextureBindingRegistry,
+} from "@napolab/texture-bridge-renderer/client";
+const registry = createSharedTextureBindingRegistry();
+const receiver = bindSharedTextureReceiver(sharedTexture, { registry });
```

- Create the registry once at the top level of the preload, next to the bind, and reuse it for any later re-bind in the same renderer process.
- TypeScript callers get a type error if they omit it. Plain JS callers that omit it, or pass `{}`, get a `TypeError` ("options.registry is required") at the call, and nothing is installed on the target.
- Binding a `sharedTexture` that already has a live binding in the same registry throws `SharedTextureReceiverAlreadyBoundError`; `dispose()` the existing binding first.

Full reference: [Migrating from `bindSharedTextureReceiver(sharedTexture)`](API.md#migrating-from-bindsharedtexturereceiversharedtexture).

### Also new in 0.19 (no code change required)

- **Natively dropped push frames are reported.** In push mode, a `createSharedTextureReceiver` bridge now emits frames the native receiver drops (unsupported pixel format, unresolvable multisampled Spout texture, failed GPU copy) on `"error"` as a `FrameReceiveError`, once per state change, with the native `code` (`"UNSUPPORTED_PIXEL_FORMAT"`, `"UNRESOLVABLE_MULTISAMPLE"`, `"COPY_FAILED"`) on its `cause`. They count toward the circuit breaker. If you call the native `TextureReceiver.onSharedTexture(callback, onError?)` directly, pass `onError` to receive them. See [`createSharedTextureReceiver`](API.md#createsharedtexturereceiveroptions-sharedtexturereceiverbridge).
- **Preview failures are reported.** The bridge emits `"previewError"` (`TextureImportError`, `TextureDeliveryError` or `PreviewLoadError`) once per failure streak, and `bridge.previewFailure` holds the current one. They never surface as `"error"` and never stop the Syphon/Spout output. See [`TextureBridge`](API.md#texturebridge).
- **`[Symbol.dispose]` comes from the native addon.** `TextureSender` and `TextureReceiver` define it themselves (same as `stop()`), so `using` works without importing core first. It needs a runtime with `Symbol.dispose` (Node.js 18.18+ / 20.4+, Electron 29+); on an older runtime the method is not defined. See [Resource Lifecycle](API.md#resource-lifecycle).
- **Frame source router.** `createFrameSourceRouter([createLocalFrameSource(bridges), createSenderFrameSource()])` lists local bridges and external senders and connects one by ref (`"local:<name>"`, `"sender:<name>"`). See [Frame source plugins](API.md#frame-source-plugins-createframesourcerouterplugins-options).
- **Windows frame size correction.** On Windows with Electron ≥ 41, `createTextureBridge` corrects a window that paints 1–2 px larger or smaller than requested at fractional display scaling (e.g. 1921×1081 for 1920×1080). If you size the window yourself, turn it off with `createTextureBridge({ correctFrameSize: false })`. See [TROUBLESHOOTING](TROUBLESHOOTING.md).

## Migration: Electron 42 / OSR device scale

Electron 42 changed offscreen rendering's default device scale factor to `1.0`
([breaking change](https://www.electronjs.org/docs/latest/breaking-changes)).
From the texture-bridge release that includes this change (see CHANGELOG),
`createTextureBridge` pins `offscreen.deviceScaleFactor: 1` on Electron ≥ 41,
making `width`/`height` mean exact pixels on every display.

- **If you used `pixelExact: true`** (e.g. on Electron 40): keep it — it is a
  no-op on Electron ≥ 41 and still required on 40.
- **If you worked around scaling yourself** (`force-device-scale-factor=1`,
  manual DIP math, removing `pixelExact` after a quarter-resolution output on
  Electron 42): those workarounds are no longer needed once you upgrade.
- **If you intentionally want a scaled framebuffer**, pass your own
  `webPreferences: { offscreen: { useSharedTexture: true, deviceScaleFactor: <n> } }` —
  a user-supplied `offscreen` block always wins.

Empirical background: `reports/2026-08-11-pixelexact-osr-scale-investigation.md`.

## Migration: Synchronous dispose (v0.14+)

Starting from v0.14, `dispose()` also `destroy()`s the offscreen
`renderWindow` synchronously instead of `close()`-ing it — see the
`dispose()` notes under [`TextureBridge`](API.md#texturebridge) above for the two
consumer-visible changes this brings (disposed-time window access, missing
close/beforeunload events).

If you previously worked around the old async `close()` by calling
`bridge.dispose()` and then your own `bridge.renderWindow.destroy()`,
**remove that external `destroy()` call** — calling it after `dispose()` now
targets an already-destroyed window, and Electron does not guarantee a second
`destroy()` is safe. Guard it or move it before `dispose()` if you can't
remove it right away
(`if (!bridge.renderWindow.isDestroyed()) bridge.renderWindow.destroy();`, or
call it **before** `dispose()`, not after).

## Migration: Explicit Disposal (v0.6+)

Starting from v0.6, `stop()` and `dispose()` are **terminal operations** that immediately release native GPU/IPC resources. Previously, resource cleanup depended on JavaScript garbage collection timing.

### What changed

| Behavior | Before (v0.5) | After (v0.6+) |
|----------|---------------|---------------|
| `sender.stop()` | No-op (GC handles cleanup) | Drops native resources immediately |
| `sender.send()` after `stop()` | Silently worked | Throws `"TextureSender has been stopped"` |
| `receiver.receiveFrame()` after `stop()` | Returned stale/null | Returns `null` |
| `receiver.hasNewFrame()` after `stop()` | Returned stale value | Returns `false` |
| `bridge.dispose()` | Stopped timers only | Fully tears down native sender + preview |

### How to migrate

**Sender** — always pair with explicit teardown:

```typescript
const sender = new TextureSender("MyApp", 1920, 1080);
try {
  sender.send(handle, w, h);
} finally {
  sender.stop(); // resources released immediately
}
```

**Receiver** — same pattern:

```typescript
const receiver = new TextureReceiver("MySender");
try {
  const frame = receiver.receiveFrame();
} finally {
  receiver.stop();
}
```

**High-level bridge** — no code changes needed if you already call `dispose()`:

```typescript
const bridge = await createTextureBridge({ ... });
// ... use bridge ...
bridge.dispose(); // now deterministic
```

**`using` declarations** (Node.js 22+, `"lib": ["ESNext.Disposable"]`):

```typescript
// Works with @napolab/texture-bridge or @napolab/texture-bridge-core:
// the native addon defines [Symbol.dispose]() on its classes when it loads
using sender = new TextureSender("MyApp", 1920, 1080);
// resources automatically released at end of scope
```

### Key rules

1. Once `stop()` or `dispose()` is called, the instance is permanently closed
2. Repeated `stop()` / `dispose()` calls are safe (idempotent)
3. Do not reuse stopped instances — create a new one instead
4. Do not rely on GC to release native resources

