---
paths:
  - '**/*.bench.ts'
  - 'packages/native/benches/**'
  - 'scripts/bench/**'
---

# Bench（push 時の性能回帰チェック）

frame ごとに走るコード（`shared-texture-receiver` の受信と fan-out、`multi-dispatcher` の dispatch、`bridge` の paint から send への転送など）を変えるときは、隣に `*.bench.ts` を置く。push 時に merge-base と比べ、遅くなっていれば push を止める。

## 書き方

```typescript
import { test } from "vitest";
import { abBench } from "@napolab/texture-bridge-bench/ab-bench";

import * as head from "./multi-dispatcher";

test("multi-dispatcher/handler frame to 4 consumers", async ({ bench }) => {
  await abBench(bench, {
    name: "multi-dispatcher/handler 4 consumers",
    head,
    path: "packages/renderer/src/client/multi-dispatcher.ts",
    setup: (mod) => {
      const dispatch = createPool(mod);
      assertReachesAll(dispatch);
      return async () => runFrames(dispatch, frames);
    },
  });
});
```

- `head` は測る module の値 import（`import * as`）で渡す。`import type` は消えるので `vitest bench --changed` が bench を選ばず、回帰を見逃す。`path` が `head` と違う module なら abBench が throw する
- `name` は `<area>/<function> <scenario>`。`Bench-Accept` の id なので変えない
- fixture は `setup` の中で作り、測る関数は `mod` から呼ぶ。base 側も同じ `setup` を base の module で呼ぶ
- fixture が本当に仕事をさせているか確かめる。native の send や `sharedTexture` の import / send が呼ばれた数を `setup` で数え、足りなければ throw する。`"error"` や `frameDropped` が出たら throw して、エラーの経路を測らないようにする
- promise を返す関数は `async` 関数で書く。tinybench はそれ以外の関数を、promise を返すか調べるために 1 回余分に呼ぶ。その呼び出しが本番の呼び出しと重なり、送信の完了待ちが壊れる
- 非同期の送信は、1 frame ごとに完了を待ってから次を送る。待たないと target が送信中のまま残り、frame を捨てる経路を測ることになる。完了の合図には fake の import が `release()` された数を使う
- 1 回の呼び出しが 10 µs 未満だと負荷の高い機械では揺れる。1 秒分の frame（60 fps なら 60 frame）や、軽いものは 10 秒分をまとめて回す
- 大きさは本番の既定値に合わせる（1080p、60 fps、multiviewer の 4 slot など）。根拠を 1 行のコメントに書く

## GPU と Electron の代わり

bench は node で動かす。bench project（root の `vitest.config.ts` の `unit`）では次のように解決する。

- `electron` は `packages/bench/src/fake-electron.ts` に、native addon の `@napolab/texture-bridge` は `packages/bench/src/fake-native.ts` に置き換える。head と base が同じ fake を使う。呼ばれた数は fake から import して数える
- `@napolab/texture-bridge-core` と `@napolab/texture-bridge-core/electron` は、import した module がある checkout（head か `.bench-base/`）の `packages/core/src` に解決する。base の module は base の core と組み合わせて測る

## 実行

```bash
pnpm bench        # head だけを測る
pnpm bench:push   # pre-push と同じ比較を手で回す（push する ref を stdin で渡す）
```

比べる相手は手元の `origin/main`（`BENCH_BASE_REF` で変えられる）との merge-base なので、push の前に `git fetch origin main` しておく。

## pre-push hook

`.husky/pre-push` → `scripts/bench/pre-push.mts`。`origin/main`（`BENCH_BASE_REF` があればその ref）との merge-base を `.bench-base/`（gitignore 済み）に checkout し、変更に関わる bench だけを `--changed` で選んで 4 round 交互に比べる。各 case の結果は `scripts/bench/report-reporter.mts` が JSONL に書き、要約を出す。

- base を `node_modules` の下に置かない。vitest は `node_modules` の下のファイルを変換せずに読むので、base の `.ts` が読めなくなる
- base の依存は `pnpm install --frozen-lockfile --ignore-scripts` で入れる。husky や electron-builder の postinstall は bench に要らない
- JavaScript の bench は、変更が `packages/` か `scripts/` に無ければ回さない。Rust の bench は下の「Rust」の節の path で別に決める。どちらにも当たらなければ hook は何もしない
- 測るのは今の working tree なので、push する ref のうち HEAD の commit を指すものだけを測る。それ以外の ref は skip したと出す
- 各 round は head と base の latency の中央値（`latency.p50`）を比べる。平均は GC 1 回で動くので使わない。4 round の比の中央値が `1 + delta`（既定 0.15）を超えた case は、同じ 4 round でもう一度測る。2 回とも超えたときだけ FAIL で push を止め、小さい方の比を出す（揺れは比を大きくする方にしか働かないため）。1 回目で収まった case は測り直さない。base に module が無い case（または base の module で `setup` が throw した case）は `new` で止めない。base に module があるのに import に失敗した case は `ERR` で push を止め、理由を出す
- 意図した遅延なら、範囲内の commit message に trailer `Bench-Accept: <name>` を足して push し直す
- `SKIP_BENCH=1 git push` で飛ばせる。working tree が dirty なら、push する commit ではなく working tree を測ったと注記が出る

## Rust（packages/native）

`packages/native` の frame ごとに走る Rust と C++ のコードを変えるときは、`packages/native/benches/` に criterion の bench を置く。push 時に JavaScript の bench と同じく merge-base と比べる。

- target は 3 つ。`benches/cpu.rs` は GPU を使わない処理（`PreviewGate`、DXGI format の対応、mac の BGRA→RGBA 変換）。`benches/gpu.rs` は paint が通る送信（Syphon の `send_surface`、Spout の `send`）。`benches/round_trip.rs` は同じ process の中で送って RGBA で読み戻す往復（Syphon の `send_rgba` → `receive_rgba`、Spout の `send` → `receive_rgba`）。GPU の 2 つは mac / win でだけ回る
- 1 回が 1 ms ほどかかる bench は `SamplingMode::Flat` にする。既定の Linear では最初の sample が 1〜2 回分しか持たない
- crate は cdylib のままにする。`rlib` を足すと公開する addon の LTO が効かなくなる（.node が 544 KB から 611 KB に増える）。bench は測るソースを `#[path = "../src/…"]` で取り込み、C++ の bridge と framework は `build.rs` の `link_benches` で bench にもリンクする
- cargo は bench を `--cfg test` で build する。fixture（`src/mac/test_support.rs` の IOSurface や in-process の receiver、`src/win/test_support.rs` の共有 texture）は `#[cfg(test)]` の module に置き、unit test と bench で共有する
- id は `<area>/<function> <scenario>`。`Bench-Accept` の id なので、測る中身（大きさや回数）を変えたら id も変える。id が変わると base に無い `new` になる
- 1 回が数 ns の処理は 10 秒分の frame（60 fps で 600 回）をまとめて回し、入力を `black_box` に通す
- 大きさは本番の既定値に合わせる（1080p など）。根拠を 1 行のコメントに書く
- GPU の往復は `sleep` で待たない。待ち時間が sleep の刻みに丸められて回帰が見えなくなる。`spin_loop` で frame が届くまで回し、届いた frame の大きさを確かめる
- fixture が仕事をしているか確かめる。測る前に 1 回通し、色の並びや大きさを `assert!` する

### 実行

```bash
pnpm bench:native   # head だけを測る（cargo bench）
pnpm bench:push     # pre-push と同じ比較を手で回す
```

### pre-push での比較

`scripts/bench/native-bench.mts`。`packages/native/{src,cpp,benches}/`・`packages/native/build.rs`・`packages/native/Cargo.toml`・root の `Cargo.toml` / `Cargo.lock`・`vendor/`・`rust-toolchain(.toml)` と `.cargo/config(.toml)`（root と `packages/native`）のどれかが変わったときだけ回す（`scripts/bench/changed-paths.mts`）。変わっていなければ cargo を起動しない。

- JavaScript と同じ `.bench-base/`（merge-base の checkout）を使う。`vendor/Syphon.framework`（win は `vendor/Spout2`）は git に無いので、head の vendor から symlink を張る（win は junction）
- head と base をそれぞれの checkout で `cargo bench --no-run` し、できた実行ファイルを 4 round 交互に回す（偶数 round は head から、奇数 round は base から）。criterion の baseline 機能は使わない。base を測り終えてから head を測ると、その間の機械の揺れが片側だけに乗るため
- round の中では target ごとに head と base を続けて回す（head の cpu、base の cpu、head の gpu…）。測る時刻が近いほど機械の揺れが両側にそろう
- 1 回の実行は `--warm-up-time 0.3 --measurement-time 0.5 --sample-size 20 --nresamples 1000`。round ごとに `CRITERION_HOME` を分ける
- 比べる値は `new/sample.json` の中で一番速い sample の 1 回あたりの時間。criterion の中央値（`estimates.json`）は使わない。他の process は sample を遅くすることしかしないので、一番速い sample が一番動かない。同じ build どうしを 4 round 比べた A/A（load 9〜44 の mac）で、cpu の case は criterion の中央値で比べると最大 1.36 倍まで動いたが、一番速い sample で比べると 1.13 倍に収まった
- 判定は JavaScript と同じ。4 round の比の中央値が `1 + delta` を超えた case のある target をもう一度 4 round 測り、2 回とも超えたら FAIL で push を止める。delta は `scripts/bench/native-ab.mts` の `deltaForTarget` で、target ごとに A/A の揺れから決めた

| target | delta | A/A の比（一番速い sample、最大） | 捕まえられる遅延 |
| --- | --- | --- | --- |
| `cpu` | 0.15 | 1.13 | 15% 超 |
| `gpu` | 0.3 | 1.20 | 30% 超 |
| `round_trip` | 1.0 | 1.70（load 30 前後） | 2 倍超（smoke check） |

- `round_trip` は smoke check として扱う。GPU、Syphon / Spout の通知の thread、CPU への読み戻しを通るので、負荷の高い機械では同じ build どうしでも 0.5〜1.7 倍に揺れる。2 倍を超える遅延（桁が変わるような回帰）しか止めない。往復の細かい遅れは `gpu` と `cpu` の case で見る
- base に `packages/native/benches` が無い、または base にその target か id が無い case は `new` で止めない。base に bench があるのに build できない、または実行が落ちた case は `ERR` で push を止める
- head の build や実行が落ちたら push を止め、理由と log の場所を出す。exit 0 でも criterion の出力（`CRITERION_HOME` の `new/benchmark.json` と `new/sample.json`）が読めない、bench の実行ファイルが 1 つも無い、1 round 目に何も測れていない、のどれかなら同じく止める。GPU の bench は mac / win でだけ中身があるので、それ以外の OS では `cpu` だけが測れていればよい
- `Bench-Accept: <id>` と `SKIP_BENCH=1` は JavaScript と同じく効く
- 別の branch と比べるときは `BENCH_BASE_REF=<ref> pnpm bench:push`（既定は `origin/main`）

## 対象外

Electron を起動する計測は hook に入れない。`packages/native/bench`（`hot-path.mjs` など、JavaScript から addon を叩く計測）や `packages/renderer/bench/e2e-latency` は手で回す。
