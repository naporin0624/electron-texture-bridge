# 設計の型の監査（2026-12-11）

対象は 2 つ。

- **(A)** コードベース：main e703a71 の `packages/{renderer,core,native}/src`
- **(B)** #174 より後に merge された PR 27 件（#174 自体は含まない）

型（P1〜P6）の定義と、ここから作った作業項目は [リファクタ計画](../docs/superpowers/plans/2026-12-11-refactor-to-design-patterns.md) にある。

## (A) コードベース

### 結論

- **P2**：公開 API と d.ts に neverthrow の Result は出ていない。core と renderer の `dist` を grep して確認した。
- **P4**：違反なし。`isURLScheme`（bridge.ts）は 1 行の分岐が 3 つだけで、閾値に届かない。
- **P5**：違反なし。cfg が付いているのは private フィールド、関数本体、`cfg_attr(allow)`、`cfg(test)`、napi ではない alias や mod だけ。
- **P1**：違反のほとんどがここに集まっている。

### 型から外れている箇所

サイズは S/M/L で表す。

| 場所 | 型 | 問題 | 目標の形 | サイズ |
| --- | --- | --- | --- | --- |
| renderer `bridge.ts:176` と、guard 10 か所 | P1 | `_disposed` が boolean で、public method が state を guard として読んでいる | `Live \| Disposed` と reducer | L |
| `bridge.ts:173,570,598` | P1 | resize と rollback で `sender` を直接代入している | sender の作り直しを effect にし、結果を follow-up event で戻す | L |
| `bridge.ts:174,183-185` | P1 | `previewManager` / `appliedPreview` / `previewPollTimer` / `previewPolling` が sibling フィールド | `PreviewTap = Off \| Applied \| Polling{timer}` | M |
| `bridge.ts:295-301` | rules | `.then().catch()` | ResultAsync を返す producer と、driver の match | S |
| `bridge.ts:504-511,646-650` | P2 | producer の中で catch して、失敗を捨てている | `fromThrowable` と、driver での判断 | S |
| renderer `shared-texture-receiver.ts:384-388` と、guard 10 か所 | P1 | `_disposed` / `_started` / `_subscribed` と `_timer \| null` を組み合わせて状態を表している | `Idle \| Polling \| Pushing \| Tripped \| Disposed` | L |
| `shared-texture-receiver.ts:394,387` | P1 | push 中だけ意味を持つ `_pending` と、稼働中だけ意味を持つ `_consecutiveErrors` が phase の外にある | variant の中に持たせる。breaker は `Tripped` への辺にする | M |
| `shared-texture-receiver.ts:200-201` | P1 | `DeliverySlot.inFlight` / `pending` をその場で書き換えている | `Idle \| Sending{queued?}` | M |
| `shared-texture-receiver.ts:881-888` | P2 | match で null に落としてから分岐している | `andThen` でつないで、最後に 1 回だけ match する | S |
| renderer `receiver.ts:48-50` | P1, P2 | boolean が 2 つと timer、それに try/catch | `Idle \| Polling \| Disposed`、`fromThrowable` | S |
| renderer `discovery.ts:18-20` | P1 | `_disposed` と timer、`_senders` が phase の外にある | `Idle{senders} \| Polling{timer,senders} \| Disposed` | S |
| renderer `preview-manager.ts:28-33` | P1 | `win \| null` / `ready` / listener が sibling | `Closed \| Loading \| Ready` | M |
| `preview-manager.ts:115-126` | P2 | import や send の失敗を黙って捨てている | イベントで通知する（ユーザー決定） | S |
| `preview-manager.ts:22`、`shared-texture-receiver.ts:108`、core `electron.ts:25` | P2 | `safeImportSharedTexture` が 3 か所に重複している | core の内部 helper にまとめる | S |
| client `shared-texture-consumer.ts:106` | P3 | モジュールレベルの `boundTargets` WeakSet | レジストリを注入する（ユーザー決定、破壊的変更） | S |
| `shared-texture-consumer.ts:212-220`、`preview-frame-consumer.ts:105` | P1 | `let disposed` が boolean | `Bound \| Disposed` | S |
| `multi-dispatcher.ts:86` | P1 | `Entry.active` が `entries.has` と同じ情報を二重に持っている | `entries.has` から導く | S |
| `frame-source/sender.ts:88` | P1 | 単独で使うと、dispose 後の connect で新しい receiver を作る | `Open \| Disposed` と、拒否する辺（ユーザー決定、fix） | S |
| core `index.ts:23-42` | P3 | import 時に native の prototype へ `Symbol.dispose` を書き込んでいる | native の class 側で持つ（ユーザー決定） | M |
| core `index.ts:74` | rules | `Number(bigint)` | 明示的に変換する helper | S |
| native `lib.rs:35-48,441-450` | P1 | `TextureSender` の `inner` / `preview_tap` が sibling の Option で、`Drop` が無い | `sender_phase.rs`：`Live{sender, tap} \| Stopped` | L |
| `lib.rs:280-331` | P1 | `set_preview` の順序のロジックをインラインで書いている | reducer の辺にする | M |
| `lib.rs:91,103,173` | P1 | `PreviewTap.detached: Arc<AtomicBool>` | `TapCell { Attached, Detached }` | S |
| mac/win `Sender` の Drop | P1 | callback の解放が、言語のフィールドの drop 順に任されている | 明示的な `destroy(self)` | S |
| mac/win `receiver.rs` | P1 | `handle` / `frame_callback` が sibling の Option（順序は destroy の中で明示している） | `Live \| Destroyed` | M |

### 準拠しているもの

- `frame-source/*`（router、router-lifecycle、transition、runner、shared-receiver、sender-connection、local）
- `forward-status.ts`、`fps-counter.ts`、`to-error.ts`、`errors.ts`、`client/preview-protocol.ts`、`worker-protocol.ts`
- core の `sendTextureFromPaintEvent` と `forwardSharedTexture`
- native の `receiver_phase.rs`、`preview_gate.rs`、`push_rejection.rs`、`rgba_layout.rs`、`pixel_format.rs`

### Quint の spec が無い、または足りないもの

| 対象 | 状況 |
| --- | --- |
| native `TextureSender` の preview tap | spec なし。リファクタの前に必須 |
| `shared-texture-receiver.ts` の poll、push の fallback、breaker | 既存の spec は push の fan-out だけを扱っている |
| `bridge.ts` の forwardFrames、Windows の preview の poll timer、target の destroyed | 既存の spec は preview tap と resize だけを扱っている |
| `shared-texture-consumer`、`multi-dispatcher` | spec なし |
| `receiver.ts`、`discovery.ts`、`preview-frame-consumer.ts` | spec なし（単純なので省いてよい候補） |

### 既存バグの疑い（未確認）

- `preview-manager.ts:129-137`：`updateSize` で `loadFile` し直しても、`ready` を false に戻していない。そのため、リロード中に `sendFrame` が届く可能性がある。vitest で再現できたら issue にする。

## (B) #174 より後に merge された PR

- **件数**：対象は 27 件。#173 は #174 より前に merge されている。
- **CI**：どの PR も、merge した時点で CI はすべて green だった。
- **ルールの基準時刻**：各 PR は、merge した時点のルールで判定した。「Quint のバグを issue にする」は #187 以降、「fork は PR で止める」は #227 以降のルール。
- **設計の型**：差分を見たかぎり、違反は無い。#216 は手本になる出来だった。

| # | 判定 | 要点 |
| --- | --- | --- |
| 178 | 違反 | Rust の doc を変えたのに `index.d.ts` を再生成していない。#224 で修正済み、#230 で再発を防止済み |
| 179, 182, 183, 186, 187, 192, 195, 197, 215, 216, 222, 224, 226, 227, 229, 230 | OK | — |
| 188 | 軽微 | review が merge の後だった。nit は #226 で回収済み |
| 193 | 軽微 | `feat(bench)` が native の CHANGELOG の Features に載った |
| 196 | 違反 | review の前に merge し、Windows の sRGB の回帰（#206）が main に約 15 分入った |
| 209, 210 | 軽微 | fork が self-review だけで merge した |
| 211, 213 | 軽微 | 上に加え、`src/` の簡略化を `test:` の commit に含めている |
| 212 | 違反 | 実際のバグ（#214）を、誤った理由で mutant を accept して隠した。self-review だけで merge した。#217 で理由を訂正済み |
| 217 | 違反（手順） | 本文に「未レビュー」と書いたまま merge した。中身は正しい |
| 228 | 軽微 | 公開 API の追加を `fix` で出している。新しい push の順序保証を Quint の spec に反映していない |

ここから出た follow-up は、計画の F1〜F6。
