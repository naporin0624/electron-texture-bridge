# Frame Source Plugins — prefix-match で source の種類を差し替えられる受信 API

## Goal

example のマルチビューアは、source の種類（`local:` / `syphon:`）ごとの処理を 3 か所に散らしている。

- preload の `parseSourceValue`：prefix を見て descriptor に変換する
- main の `multi-connect`：`switch (source.kind)` の各 case に接続処理が 20 行ずつある
- main の `multi-list-sources`：種類ごとに一覧を作る

これを `packages/renderer` の公開 API にする。1 つの種類を 1 つの plugin にまとめ、
`"<prefix><id>"` という ref 文字列を main 側の router が plugin に振り分ける。
種類を足すときは plugin を書いて登録するだけにする（`.claude/skills/prefix-match-processor`）。

追加のみの変更（`feat(renderer):`）。既存の公開 API は変えない。

## 決定事項（ユーザー確認済み）

| 項目 | 決定 |
| --- | --- |
| 置き場所 | `packages/renderer` の公開 API。example はその利用側として移行する（同じ PR） |
| plugin の責務 | 一覧（list）+ 接続（connect）。ref の解釈は router が prefix で行う |
| ref を解釈するプロセス | main。preload は `<select>` の値（ref 文字列）をそのまま IPC で送る |
| 公開する型と Result | 公開する plugin / router の型は Result を使わない。runner は内部で `Result` を使い、`.match` は router の公開メソッドの 1 か所だけ（memory: neverthrow-api-boundary） |
| 移す範囲 | (a) 種類ごとの list / connect、(b) 外部 sender の receiver を `(senderName, flipY)` ごとに共有して参照を数える仕組み。slot 番号の管理は example に残す |
| 外部 sender plugin の名前 | OS に依存しない `sender:`（mac は Syphon、Windows は Spout）。factory は `createSenderFrameSource` |
| 新しい種類 | 追加しない（Spout 専用 plugin などは別 PR） |

## 参照した既存実装

- request-invite-system `packages/electron/src/renderer/src/adapters/toast/`
  - `types.ts`：`interface ToastPlugin<T> { run(log): Result<T, ToastInput> }`
  - `toast.runner.ts`：`[head, ...tail]` で再帰し、最初の `ok` を返す runner
  - `toast.plugins.ts` / `toast.processor.ts`：plugin の実装と登録一覧
- Genovese `src/renderer/src/render-engine/plugin-kernel/kernel.ts`
  - plugin が `commandPrefixes` を宣言する
  - 生成時に、prefix の重複を throw する
  - 振り分けは prefix の長い順（`sort((a, b) => b.length - a.length)`）

この計画は、公開 plugin が `prefix` を宣言する Genovese の形に合わせる。
router は生成時に重複を throw し、prefix の長い順に並べ、内部 runner に渡す。

## Design

### 公開 API（`packages/renderer/src/index.ts` から直接 export。barrel は作らない）

```ts
/** list() が返す 1 件。ref をそのまま connect() に渡せる */
export interface FrameSourceEntry {
  readonly ref: string;   // "<prefix><id>" 例: "sender:Resolume"
  readonly label: string; // UI 表示用
  readonly group: string; // plugin の group（optgroup の見出しなど）
}

export interface FrameSourceConnectOptions {
  readonly extraArgs?: readonly unknown[];
  /** 外部 sender のみ有効。receiver の共有キーの一部になる。未指定なら receiver に渡さず、プラットフォーム既定に任せる */
  readonly flipY?: boolean;
  /** 転送の状態が変わったときだけ呼ばれる（FrameForwardOptions.onStatus と同じ） */
  readonly onStatus?: (status: ForwardStatus) => void;
  /** 受信側の fps。共有 receiver の場合は、つながっている全接続に届く */
  readonly onFps?: (fps: number) => void;
  /** 受信側のエラー。共有 receiver の場合は、つながっている全接続に届く */
  readonly onError?: (error: Error) => void;
}

/** 利用者が実装できる plugin。Result は使わない */
export interface FrameSourcePlugin {
  readonly prefix: string; // 例 "local:" / "sender:"。空文字は不可
  readonly group: string;
  list(): readonly { readonly id: string; readonly label: string }[];
  /** id が見つからなければ FrameSourceNotFoundError を throw する */
  connect(id: string, target: WebContents, options: FrameSourceConnectOptions): FrameForward;
  /** plugin が持つ資源（共有 receiver など）を解放する。冪等 */
  dispose?(): void;
}

export interface FrameSourceRouterOptions {
  /** ある plugin の list() が throw したとき。その plugin は 0 件として扱い、他の plugin の結果は返す */
  readonly onListError?: (error: Error, plugin: FrameSourcePlugin) => void;
}

export interface FrameSourceRouter {
  list(): readonly FrameSourceEntry[];
  /** どの prefix にも当たらない ref は UnknownFrameSourceError を throw する */
  connect(ref: string, target: WebContents, options?: FrameSourceConnectOptions): FrameForward;
  /** 全 plugin の dispose を、登録と逆の順で呼ぶ。冪等 */
  dispose(): void;
}

export const createFrameSourceRouter: (
  plugins: readonly FrameSourcePlugin[],
  options?: FrameSourceRouterOptions,
) => FrameSourceRouter;

export const createLocalFrameSource: (
  bridges: ReadonlyMap<string, { readonly label: string; readonly bridge: TextureBridge }>,
) => FrameSourcePlugin; // prefix "local:", group "local"。Map は参照のまま持ち、後から追加された bridge も見える

export const createSenderFrameSource: (options?: {
  readonly pollIntervalMs?: number; // 既定 8（example と同じ）
}) => FrameSourcePlugin; // prefix "sender:", group "sender"
```

`createSenderFrameSource` は `createSenderFrameSourceWith(deps)` に本体を置き、実物の依存を束ねる。
これは `createTextureBridgeWith` と同じ DI の形で、
deps は `listSenders` と `createReceiver`（= `createSharedTextureReceiver`）。

### Error class（`src/errors.ts` に追加して export する）

| class | いつ |
| --- | --- |
| `UnknownFrameSourceError` | router.connect の ref がどの prefix にも当たらない |
| `FrameSourceNotFoundError` | prefix は当たったが、plugin がその id を知らない（local の未知 id など） |
| `FrameSourcePrefixConflictError` | createFrameSourceRouter に同じ prefix の plugin が 2 つある、または prefix が空 |

### 内部（非公開）

```
packages/renderer/src/frame-source/
  types.ts           // 公開 interface + 内部の Plugin 型
  runner.ts          // createRunner（first-match。request-invite-system の toast.runner と同じ形）
  router.ts          // createFrameSourceRouter：検証 → 長い順に並べる → 公開 plugin を内部 Plugin に包む → runner
  local.ts           // createLocalFrameSource
  sender.ts          // createSenderFrameSource / createSenderFrameSourceWith
```

- 内部の `Plugin` は `run(ref: string): Result<ResolvedFrameSource, string>`
  - `ResolvedFrameSource = { plugin: FrameSourcePlugin; id: string }`
  - prefix に当たらなければ `err(ref)` を返す
- `router.connect` は `runner(ref).match(({ plugin, id }) => plugin.connect(id, target, options ?? {}), (ref) => { throw new UnknownFrameSourceError(...) })`
  - `.match` を呼ぶのはここだけ
- `router.list` は plugin ごとに `Result.fromThrowable` で包み、モジュールスコープで 1 回束縛する
  - err の plugin は `onListError` に渡し、0 件として扱う
  - entry の `ref` は `plugin.prefix + id` にする

### sender plugin の振る舞い（example の `SharedSyphonReceiver` 一式を移す）

- 共有キーは `${senderName}\u0000${flipY}`。`flipY` 未指定のときは `${senderName}\u0000default` で、明示した `true` / `false` とは別の receiver になる
- `flipY` 未指定のときは receiver factory に `flipY` を渡さない。`createSharedTextureReceiver` のプラットフォーム既定（macOS は反転、Windows は何もしない）に任せる
- 同じキーの 2 回目以降の connect は、同じ receiver に `forwardFrames` を足すだけにする
- receiver の `start()` は、最初の forward を足した後に呼ぶ。早いエラーにも届け先があるようにするため
- receiver の `fps` / `error` イベントは、その時点でつながっている全接続の `onFps` / `onError` に配る
- connect が返す `FrameForward`
  - `dispose()` はその接続だけを外す
  - 最後の接続が外れたら receiver を dispose し、共有の Map から消す
  - `dispose()` は冪等
  - `active` は中の forward の `active` を返す
- plugin の `dispose()` はすべての receiver を dispose する
- `list()` の label は `appName` があれば `${name} (${appName})`、なければ `name`

### local plugin の振る舞い

- `connect(id)` は `bridges.get(id)?.bridge.forwardFrames(target, { extraArgs, onStatus })`
- id が無ければ `FrameSourceNotFoundError` を throw する。IPC の invoke を reject させるため
- `flipY` / `onFps` / `onError` は使わない

## example の移行

- main
  - `SlotSourceDescriptor`、`SharedSyphonReceiver` 一式、`switch (source.kind)` を削除する
  - `createFrameSourceRouter([createLocalFrameSource(localBridges), createSenderFrameSource()], { onListError: console.error })`
  - `multi-list-sources` は `router.list()` を返す
  - `multi-connect(slot, ref: string, flipY)`
    - slot の検証は今のまま
    - `typeof ref !== "string"` なら throw する
    - `router.connect(ref, multiviewerWindow.webContents, { extraArgs: [slot], flipY, onStatus, onFps, onError })`
    - 状態の文言は `connected: ${ref}` / `error: ...` / `fps: ...` にする
  - slots の Map と dispose の経路（closed / did-navigate / render-process-gone）は今のまま
  - ウィンドウ close では `router.dispose()` も呼ぶ
- preload
  - `SlotSourceDescriptor`、`parseSourceValue`、`describeSource` を削除する
  - `populateSourceSelect` は `entry.group` ごとに optgroup（`[local]` / `[sender]`）を作り、`option.value = entry.ref` にする
  - connect 成功時の文言は `connected: ${ref}` にする

## Tasks（TDD。各タスクは失敗するテスト → 実装 → `pnpm --filter @napolab/texture-bridge-renderer test`）

1. **runner**：`createRunner` のテスト
   - 空の配列は `err`
   - 最初に `ok` を返した plugin の結果を使う
   - 後ろの plugin は呼ばれない
2. **errors**：3 つの Error class を追加する（`name` と message。`errors.test.ts` に追記）
3. **router**
   - prefix の重複や空の prefix で `FrameSourcePrefixConflictError` を投げる
   - 長い prefix が優先される（`"a:"` と `"a:b:"` を逆の順で登録しても `"a:b:x"` は後者に行き、id は `"x"` になる）
   - 未知の ref で `UnknownFrameSourceError` を投げる
   - list が ref を組み立てる
   - 1 つの plugin の list が throw しても他は返り、`onListError` が呼ばれる
   - dispose は逆順で、冪等
4. **local plugin**：fake の TextureBridge で確かめる
   - list
   - connect が `extraArgs` / `onStatus` を渡す
   - 未知の id で `FrameSourceNotFoundError` を投げる
   - 生成後に Map に足した bridge も見える
5. **sender plugin**：fake の receiver で確かめる
   - 同じキーなら receiver は 1 つ
   - `flipY` が違えば別の receiver（`true` / `false` / 未指定の 3 通り）
   - `flipY` 未指定なら receiver factory に `flipY` を渡さない
   - `start` は最初の forward の後
   - fps / error が全接続に届く
   - 最後の dispose で receiver が dispose される
   - 接続の dispose は冪等
   - plugin の dispose で全 receiver を解放する
   - list の label
6. **公開**：`index.ts` に export を足す。`packages/renderer` の README / docs に API の節があれば追記する
7. **example 移行**：上の「example の移行」をそのまま行う
8. `pnpm lint && pnpm typecheck && pnpm test`

## 確認（CLAUDE.md の流れ）

1. e2e
   - example をマルチビューアのみのモードで起動する
   - local の source と sender の source（Grid-Demo の sender で可）を各 slot につなぐ
   - 次の 3 点を確かめる
     - 描画される
     - fps の表示が出る
     - 切断後に同じ sender を 2 slot でつなぎ直せる
   - 起動した electron は必ず kill する
2. review agent
3. ready なら PR → CI → merge

## 追加タスク（ユーザー確認済み：2026-12-11）

state の持ち方は `.claude/skills/modeling-state-transitions` に従う。

- 状態は判別共用体にする
- 遷移は純粋な reducer にする
- 副作用は effect を値で返す
- 辺は `defineTransition` で定義し、routing 配列に並べる

CLAUDE.md の spec 駆動開発の節に従い、次の順で進める。

9. **Quint の spec を先に書く**（`checking-lifecycles-with-quint`）
   - `specs/frame_source_sender.qnt`：共有 receiver の phase（`Idle` / `Receiving` / `Released`）と接続の state（`Attached` / `Detached`）。TS の名前と 1 対 1 にし、遷移 1 つを action 1 つにする。effect は ghost state として記録する
   - `specs/frame_source_router.qnt`：最長の prefix が勝つ、一致しなければ拒否する、重複と空の prefix を拒否する、dispose はすべての plugin を試す
   - 不変条件ごとに 2 方向を確かめる
     - 正しい構成で保たれる
     - bug 構成で破れる（spec の検出力）
10. **reducer 化**
    - sender plugin の共有 receiver と接続、router の lifecycle を、`reduce` / `defineTransition` + `TRANSITIONS` + driver の `dispatch` に書き直す
    - runner は `src/frame-source/runner.ts` の `createRunner` を共有する
    - 一致しない組は、名前付きの Error class で throw する
    - 遅れて届いてよいイベントは、何も変えない行として明示する
    - reducer は mock なしの表形式でテストする
11. **mutator**
    - `pnpm --filter ./packages/renderer exec mutator --since origin/main` を実行し、生き残った mutant をテストで潰す
    - 等価な mutant は `mutator accept` で記録する
    - CI の job は #130 の担当なので、この PR では足さない
