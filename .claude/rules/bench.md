---
paths:
  - '**/*.bench.ts'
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

比べる相手は手元の `origin/main` との merge-base なので、push の前に `git fetch origin main` しておく。

## pre-push hook

`.husky/pre-push` → `scripts/bench/pre-push.mts`。`origin/main` との merge-base を `.bench-base/`（gitignore 済み）に checkout し、変更に関わる bench だけを `--changed` で選んで 4 round 交互に比べる。各 case の結果は `scripts/bench/report-reporter.mts` が JSONL に書き、要約を出す。

- base を `node_modules` の下に置かない。vitest は `node_modules` の下のファイルを変換せずに読むので、base の `.ts` が読めなくなる
- base の依存は `pnpm install --frozen-lockfile --ignore-scripts` で入れる。husky や electron-builder の postinstall は bench に要らない
- 変更が `packages/` か `scripts/` に無ければ bench を回さない
- 測るのは今の working tree なので、push する ref のうち HEAD の commit を指すものだけを測る。それ以外の ref は skip したと出す
- 各 round は head と base の latency の中央値（`latency.p50`）を比べる。平均は GC 1 回で動くので使わない。4 round の比の中央値が `1 + delta`（既定 0.15）を超えた case は、同じ 4 round でもう一度測る。2 回とも超えたときだけ FAIL で push を止め、小さい方の比を出す（揺れは比を大きくする方にしか働かないため）。1 回目で収まった case は測り直さない。base に module が無い case（または base の module で `setup` が throw した case）は `new` で止めない。base に module があるのに import に失敗した case は `ERR` で push を止め、理由を出す
- 意図した遅延なら、範囲内の commit message に trailer `Bench-Accept: <name>` を足して push し直す
- `SKIP_BENCH=1 git push` で飛ばせる。working tree が dirty なら、push する commit ではなく working tree を測ったと注記が出る

## 対象外

native addon（Syphon / Spout）と実 GPU を使う計測は hook に入れない。`packages/native/bench` や `packages/renderer/bench/e2e-latency` は手で回す。hook では node で動く JavaScript の計算だけを測る。
