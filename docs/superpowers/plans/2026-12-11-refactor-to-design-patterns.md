# リファクタ計画：コードベースを今回の設計の型にそろえる

## Goal

2026-12-11 の一連の作業（#174、#192、#216、#230 ほか。P5 のルールは、まだ merge されていない #235 で入る予定）で、このリポジトリの設計の型が固まった。この計画は、まだ型から外れているコードを、PR 単位の作業に分けてそろえる。あわせて、#174 より後に merge された PR を監査して見つかった手順上の抜けを、follow-up として整理する。

調査の生データは [reports/2026-12-11-design-pattern-audit.md](../../../reports/2026-12-11-design-pattern-audit.md) にある。

## そろえる型

| # | 型 | 出典 |
| --- | --- | --- |
| P1 | ライフサイクルの状態は 1 つの判別共用体。遷移は純粋な reducer で、effect は値で返す。driver だけが状態を代入する。Rust では `_` を使わない網羅的な `match` を書き、解放順序は effect として明示する | `.claude/skills/modeling-state-transitions` |
| P2 | neverthrow の Result は内部だけで使う。公開 API と d.ts には出さない。`fromThrowable` はモジュールスコープで 1 回だけ束縛し、`.match` は境界で 1 回だけ呼ぶ | `.claude/skills/consuming-results-at-api-boundaries`、`chaining-neverthrow-results` |
| P3 | 副作用の場所が見える API にする。`installXXX(): void` や、隠れたモジュールレベルの可変状態を作らない。書き換える対象は引数で注入し、操作は handle で返す | memory: explicit-side-effect-api |
| P4 | 種類が増え続ける prefix の分岐は、plugin と first-match の runner にする | `.claude/skills/prefix-match-processor` |
| P5 | `#[napi]` の公開項目を cfg の後ろに置かない | issue #231。ルールの文書 `.claude/rules/native-napi-exports.md` と検査は、PR #235（まだ merge されていない）で追加される予定 |
| P6 | ライフサイクルや非同期の順序を持つコードは、先に `specs/*.qnt` を書く | `.claude/skills/checking-lifecycles-with-quint`、CLAUDE.md |

## 現状（main e703a71 の監査）

- **準拠しているもの**
  - P2：公開 API と d.ts に Result は出ていない。
  - P4：違反なし。
  - P5：違反なし。
  - P1 の手本：`frame-source/*` と native の `receiver_phase.rs`。
- **外れているもの**：ほぼすべてが P1 に集中している。次の 3 つが大きい。
  - renderer の `bridge.ts`：`_disposed` と、preview の sibling フィールド 4 つ
  - renderer の `shared-texture-receiver.ts`：boolean が 3 つあり、状態がその組み合わせで決まる
  - native の `TextureSender`：`Option` が 2 つ並んでいて、`Drop` が無い
- **P3**：次の 2 つ。
  - core の import 時に prototype を書き換えている（`Symbol.dispose`）
  - client の `boundTargets` WeakSet

## 決定事項（ユーザー確認済み：2026-12-11）

| 項目 | 決定 | リリース |
| --- | --- | --- |
| `createSenderFrameSource` を単独で使ったときの、dispose 後の `connect` | Open/Disposed の状態を持たせ、名前付きの Error で拒否する | `fix(renderer)`（patch） |
| core の import 時の `Symbol.dispose` パッチ | native（napi）の class 側で `Symbol.dispose` を持ち、core のパッチをやめる。napi で書けるかを先に調べ、書けなければ報告して判断を仰ぐ | 挙動を保てるなら `refactor` |
| client の二重 bind 検出の `WeakSet` | レジストリを引数で注入する形にする | 公開 API の引数が変わるので `feat(renderer)!`（`bump-minor-pre-major` なので minor） |
| preview の送信や import の失敗 | 黙って捨てず、bridge のイベントで利用者に通知する | `feat(renderer)` |

## 作業項目（1 項目 = 1 PR）

依存の無いものから順に並べている。「spec 先」と書いた項目は、Quint の spec を書いて merge してから実装に入る。

| ID | 作業 | 型 | 依存 / 前提 | spec | 公開 API / リリース | 検証 |
| --- | --- | --- | --- | --- | --- | --- |
| R1 | `receiver.ts` を `Idle \| Polling{timer} \| Disposed` と reducer にする。try/catch を `fromThrowable` にする | P1, P2 | なし | 不要 | なし / `refactor` | vitest、mutator |
| R2 | `discovery.ts` を `Idle{senders} \| Polling{timer,senders} \| Disposed` にする | P1 | なし | 不要 | なし（private のみ） | vitest、mutator |
| R3 | client の `shared-texture-consumer` / `preview-frame-consumer` の `let disposed` を union にする。`multi-dispatcher` の `Entry.active` は `entries.has` から導く | P1 | なし | 任意 | なし | vitest、mutator |
| R4 | `SenderFrameSource` に Open/Disposed を入れ、dispose 後の connect を拒否する | P1 | なし | `frame_source_sender.qnt` に辺を足す | `fix(renderer)` | vitest、Quint、mutator |
| R5 | `preview-manager.ts` を `Closed \| Loading{win,listener} \| Ready{win,listener}` にする | P1 | 先に、既存バグ「`updateSize` のリロード中に送信する」を vitest で再現し、別 PR で直す | `preview_manager.qnt` を phase の名前で書き直す | なし | vitest、Quint、e2e |
| R6 | preview の失敗をイベントで通知する。3 か所に重複している `safeImportSharedTexture` を core の内部 helper に寄せる。エラーの変換は 3 か所で違う（`TextureImportError` / `toError` / `toCauseError`）ので、shared-texture-receiver の `TextureImportError` への変換は保つ | P2, P3 | R5 の後 | 不要 | 公開イベントの追加 / `feat(renderer)` | vitest、e2e |
| R7a | `shared_texture_receiver.qnt` を拡張する（poll mode、push から poll への fallback、circuit breaker、`_onPushRejected`、slot の phase） | P6 | なし | **spec そのもの** | — | Quint の両方向 |
| R7b | `shared-texture-receiver.ts` を `Idle \| Polling \| Pushing{held?} \| Tripped \| Disposed` と reducer にする。slot も `Idle \| Sending{queued?}` にする | P1 | R7a | R7a | なし | vitest、mutator、e2e（mac）、platform-smoke（win） |
| R8a | `texture_bridge_resize.qnt` を拡張する（forwardFrames の entry、Windows の preview poll timer、target の destroyed） | P6 | なし | **spec そのもの** | — | Quint の両方向 |
| R8b | `bridge.ts` を `Live \| Disposed` と `PreviewTap = Off \| Applied \| Polling` にする。sender の作り直しを effect と follow-up event にする | P1, P2 | R8a。bridge.ts を触る open PR（#191、#102）の merge を待つ | R8a | なし | vitest、mutator、e2e、platform-smoke（win の poll） |
| R9a | native の `TextureSender` の preview tap の spec を書く（set_preview の付け替え、stop、TSFN のキュー、detached） | P6 | なし | **spec そのもの** | — | Quint の両方向 |
| R9b | `sender_phase.rs` を作って `TextureSender` を移す。`Live{sender, tap: Off\|On}` \| `Stopped`、`TapCell { Attached, Detached }`、解放順序は effect にする | P1 | R9a | R9a | なし | cargo test（表）、e2e、**platform-smoke（mac/win）** |
| R10 | mac/win の `Sender` / `Receiver` で、Drop の順序を明示した `destroy(self)` にする。`Live \| Destroyed` にする | P1 | R9b と同じ PR か、その直後 | 不要 | なし | platform-smoke は R9b とまとめて 1 回で済ませる |
| R11 | `Symbol.dispose` を native の class で持ち、core の prototype パッチ（`core/index.ts:23-42`）を消す | P3 | R9b の後。先に napi で書けるかを調べる | 不要 | 挙動を保てるなら `refactor` | vitest（`using`）、platform-smoke |
| R12 | `core/index.ts:74` の `Number(bigint)` を、明示的に変換する helper にする | rules | なし | 不要 | なし | vitest、platform-smoke（win） |
| R13 | client の二重 bind 検出のレジストリを、引数で注入する形にする | P3 | R3 の後 | 不要 | **`feat(renderer)!`** | vitest、docs の移行手順 |

## 手順上の follow-up（#174 より後の PR 監査から）

| ID | 内容 | 根拠 |
| --- | --- | --- |
| F1 | release PR #135 の CHANGELOG を整理する。native の Features から bench の 2 行を外し、#228 の `onError` 追加を Features に移す。renderer の Features にある bench の 2 行（#149 由来。監査の範囲外）を一緒に外すかも決める | #193、#228 |
| F2 | `texture_receiver_push.qnt` に、push の rejection の順序（frame と同じ TSFN の FIFO）と「同じ理由は 1 回だけ報告する」性質を加える | #228 |
| F3 | mutant の never-default を accept する前に、その値が公開入力から届くなら実行時の検証があるかを確かめる、という手順を rule に書く（mutator の skill は直接編集しない） | #212 → #214 |
| F4 | 未レビューの PR や fork が作った PR を、親 session の review が READY になるまで merge できないようにする（ラベルか hook） | #188、#196、#209〜#213、#217 |
| F5 | Windows の native（`cpp/win`、`src/win`）を変える PR は、platform-smoke の green と review の READY の両方を merge の条件にする | #196 の回帰（#206） |
| F6 | `src/` の等価な簡略化は `refactor:` の commit に分ける、と commit の規約に書く | #211、#213 |

## 進め方

- 各項目は issue にする。型の作業（R1〜R13）と手順の follow-up（F1〜F6）は、それぞれ別の親 issue の sub-issue にまとめる。着手するときは、CLAUDE.md の手順どおり fork session を起動する。fork session は PR を作って CI を通すところまでを行い、review、merge、片付けは親 session が行う。
- 実装の手順は、どの項目も同じにする。
  1. spec（必要な場合）
  2. vitest の TDD、または cargo test の表
  3. mutator（変更したパッケージ）
  4. e2e、platform-smoke（必要な場合）
  5. review agent
- 既存バグが見つかったら、`origin/main` から別の PR にする。その上にリファクタを積む（memory: separate-preexisting-bug-prs）。
- Quint の反例が vitest で再現したら、直すかどうかに関係なく issue にする。
