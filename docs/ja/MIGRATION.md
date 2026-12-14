# 移行ガイド

破壊的変更とその対応方法を、新しいものから順に紹介します。

## 移行ガイド: shared texture のバインド registry（v0.19+）

### 破壊的変更: `bindSharedTextureReceiver` に `{ registry }` が必要になりました

`bindSharedTextureReceiver(sharedTexture)` は 2 つ目の引数が必須になりました。以前のバージョンは、生きているバインドを module の中の隠れた set で管理していました。その set を、利用者が作って渡す registry に置き換えています。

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

- registry は preload のトップレベルで、バインドのそばに 1 つだけ作り、同じ renderer プロセスで後からバインドし直すときも使い回してください。
- TypeScript では、registry を省くと型エラーになります。素の JS で省いたとき、または `{}` を渡したときは、呼び出しの時点で `TypeError`（"options.registry is required"）を投げ、target には何も設定しません。
- 同じ registry にすでに生きているバインドがある `sharedTexture` をバインドすると、`SharedTextureReceiverAlreadyBoundError` を投げます。先に既存のバインドを `dispose()` してください。

詳細: [`bindSharedTextureReceiver(sharedTexture)` からの移行](API.md#bindsharedtexturereceiversharedtexture-からの移行)

### 0.19 で増えたもの（コードの変更は不要）

- **native で捨てられた push のフレームを通知します。** push モードの `createSharedTextureReceiver` の bridge は、native の receiver が届けずに捨てたフレーム（対応していない pixel format、resolve できない multisample の Spout テクスチャ、GPU コピーの失敗）を、状態が変わるたびに 1 回、`"error"` に `FrameReceiveError` として出します。`cause` に native の `code`（`"UNSUPPORTED_PIXEL_FORMAT"`、`"UNRESOLVABLE_MULTISAMPLE"`、`"COPY_FAILED"`）が入り、サーキットブレーカーにも数えます。native の `TextureReceiver.onSharedTexture(callback, onError?)` を直接使っている場合は、`onError` を渡すと受け取れます。[`createSharedTextureReceiver`](API.md#createsharedtexturereceiveroptions-sharedtexturereceiverbridge) を参照してください。
- **プレビューの失敗を通知します。** bridge は `"previewError"`（`TextureImportError`、`TextureDeliveryError`、`PreviewLoadError`）を失敗が続く間に 1 回だけ出し、今の失敗は `bridge.previewFailure` で読めます。`"error"` には出ず、Syphon/Spout の出力も止まりません。[`TextureBridge`](API.md#texturebridge) を参照してください。
- **`[Symbol.dispose]` を native addon が持つようになりました。** `TextureSender` と `TextureReceiver` が自分で定義するので（`stop()` と同じ）、core を先に import しなくても `using` が使えます。`Symbol.dispose` のあるランタイム（Node.js 18.18+ / 20.4+、Electron 29+）が必要で、古いランタイムではメソッドが定義されません。[リソースのライフサイクル](API.md#リソースのライフサイクル) を参照してください。
- **フレームソースのルーター。** `createFrameSourceRouter([createLocalFrameSource(bridges), createSenderFrameSource()])` で、ローカルの bridge と外部のセンダーを一覧し、ref（`"local:<name>"`、`"sender:<name>"`）で 1 つにつなげます。[Frame source plugin](API.md#frame-source-plugin-createframesourcerouterplugins-options) を参照してください。
- **Windows のフレームサイズの補正。** Windows で Electron ≥ 41 のとき、`createTextureBridge` は小数のディスプレイスケーリングで要求より 1〜2 px 大きい・小さいフレームを描くウィンドウ（1920×1080 に対して 1921×1081 など）のサイズを補正します。ウィンドウのサイズを自分で決めている場合は `createTextureBridge({ correctFrameSize: false })` で止めてください。英語版の [TROUBLESHOOTING](../TROUBLESHOOTING.md) を参照してください。

## 移行ガイド: Electron 42 / OSR デバイススケール

Electron 42 でオフスクリーンレンダリングのデフォルトデバイススケールファクターが `1.0` に変更されました（[breaking change](https://www.electronjs.org/docs/latest/breaking-changes)）。この変更を含む texture-bridge のリリース以降（CHANGELOG 参照）、`createTextureBridge` は Electron ≥ 41 で `offscreen.deviceScaleFactor: 1` を固定するため、`width`/`height` はどのディスプレイでも正確なピクセル数を意味するようになります。

- **`pixelExact: true` を使っていた場合**（Electron 40 など）: そのままで問題ありません — Electron ≥ 41 では no-op であり、40 では引き続き必要です。
- **自分でスケーリングを回避していた場合**（`force-device-scale-factor=1`、手動の DIP 計算、Electron 42 で 1/4 解像度になった後に `pixelExact` を外す、など）: アップグレード後はこれらの回避策は不要になります。
- **意図的にスケーリングされたフレームバッファが欲しい場合**は、自分で `webPreferences: { offscreen: { useSharedTexture: true, deviceScaleFactor: <n> } }` を渡してください — ユーザー指定の `offscreen` ブロックは常に優先されます。

実測データの背景: `reports/2026-08-11-pixelexact-osr-scale-investigation.md`。

## 移行ガイド: 同期 dispose（v0.14+）

v0.14 以降、`dispose()` はオフスクリーンの `renderWindow` を `close()` するのではなく、同期的に `destroy()` するようになりました。これによって利用者から見える変化が 2 点あります（disposed 後のウィンドウアクセス、close/beforeunload イベントが発火しなくなる点）— 詳細は [`TextureBridge`](API.md#texturebridge) の `dispose()` の説明を参照してください。

以前、非同期だった旧 `close()` の挙動を回避するために `bridge.dispose()` の後で自前の `bridge.renderWindow.destroy()` を呼んでいた場合は、**その外部からの `destroy()` 呼び出しを削除してください**。`dispose()` の後にこれを呼ぶと、すでに破棄済みのウィンドウを対象にすることになり、Electron は 2 回目の `destroy()` が安全であることを保証していません。すぐに削除できない場合は、ガードするか `dispose()` より前に移動してください
（`if (!bridge.renderWindow.isDestroyed()) bridge.renderWindow.destroy();` とするか、`dispose()` の**前**に呼ぶ、後には呼ばない）。

## 移行ガイド: 明示的な解放（v0.6+）

v0.6 以降、`stop()` と `dispose()` は**終端操作**となり、呼び出すと即座にネイティブの GPU / IPC リソースを解放します。以前はリソースの解放タイミングが JavaScript のガベージコレクションに依存していました。

### 変更点

| 挙動 | 変更前（v0.5） | 変更後（v0.6+） |
|----------|---------------|---------------|
| `sender.stop()` | no-op（GC が解放を担当） | native リソースを即座に drop する |
| `stop()` 後の `sender.send()` | 黙って動いていた | `"TextureSender has been stopped"` を throw する |
| `stop()` 後の `receiver.receiveFrame()` | 古い値または null を返していた | `null` を返す |
| `stop()` 後の `receiver.hasNewFrame()` | 古い値を返していた | `false` を返す |
| `bridge.dispose()` | タイマーの停止のみ | native sender + preview を完全に teardown する |

### 移行方法

**Sender** — 常に明示的な teardown とペアで使う：

```typescript
const sender = new TextureSender("MyApp", 1920, 1080);
try {
  sender.send(handle, w, h);
} finally {
  sender.stop(); // resources released immediately
}
```

**Receiver** — 同じパターン：

```typescript
const receiver = new TextureReceiver("MySender");
try {
  const frame = receiver.receiveFrame();
} finally {
  receiver.stop();
}
```

**高レベルの bridge** — すでに `dispose()` を呼んでいるならコード変更は不要：

```typescript
const bridge = await createTextureBridge({ ... });
// ... use bridge ...
bridge.dispose(); // now deterministic
```

**`using` 宣言**（Node.js 22+、`"lib": ["ESNext.Disposable"]`）：

```typescript
// @napolab/texture-bridge と @napolab/texture-bridge-core のどちらからでも使える:
// native アドオンが読み込み時にクラスへ [Symbol.dispose]() を定義する
using sender = new TextureSender("MyApp", 1920, 1080);
// resources automatically released at end of scope
```

### 主なルール

1. `stop()` または `dispose()` を呼んだら、そのインスタンスは永続的に closed 状態になる
2. `stop()` / `dispose()` の複数回呼び出しは安全（idempotent）
3. 停止済みインスタンスを再利用せず、新しく作り直す
4. native リソースの解放を GC に依存しない
