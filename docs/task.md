# やりたいこと

- [x] `installXXX(): void` のように副作用だけを起こす API をやめ、副作用の場所が見える API にする。最初の対象は `installSharedTextureReceiver` で、`bindSharedTextureReceiver(sharedTexture)` が `{ consume, dispose }` を返す形にする（[plan](superpowers/plans/2026-11-01-bind-shared-texture-receiver.md)）
- [x] 内部の preview window（`packages/renderer` の `preview-preload.js`）が `sharedTexture.setSharedTextureReceiver` を直接呼んでいる。`bindSharedTextureReceiver(sharedTexture).consume(...)` に寄せる（別 PR）
- [ ] `packages/example/src/main/index.ts` 150 行目付近のコメント「`createSharedTextureReceiver` は poll する」を直す。実際は mac/win では push がデフォルト（別 PR）
- [ ] example のマルチビューアが他のウィンドウに隠れると rAF が止まって描画されなくなる。`backgroundThrottling: false` などで、隠れていても描画を続けるようにする（別 PR）
- [x] `receiveFrame()` が mac / win の両方で RGBA の順に返すことを、Rust の cargo test で確かめる（`send_rgba` で既知の色を送り `receive_rgba` で読む）。platform-smoke（workflow_dispatch）で実行する。#101 のマージ前に別 PR として作り、マージまで Windows では失敗する
- [ ] `spout_bridge.cpp` の BGRA→RGBA 変換を 1 つの helper にまとめ、`spout_receiver_receive_rgba` と `read_mapped_preview` の両方から使う。BGRA かどうかの判定もそろえる（#109）
- [x] Genovese と同じ A/B bench を入れる。vitest を 5 に上げ、`packages/bench`（abBench）と `scripts/bench`（pre-push で merge-base と比べ、遅くなれば push を止める）を移植する。最初の bench は `shared-texture-receiver`・`multi-dispatcher`・`bridge` の paint 転送。husky は pre-commit で lint・typecheck、pre-push で bench を回す
- [x] Genovese と同じように prefix-match-processor で plugin システムを入れる。マルチビューアの source の種類（local / 外部 sender）を `packages/renderer` の公開 API `createFrameSourceRouter` + plugin にする（[plan](superpowers/plans/2026-12-11-frame-source-plugins.md)）
- [x] Rust（packages/native）にも bench を入れる。GPU を使わない処理（BGRA→RGBA 変換・PreviewGate・format 対応）と、mac/win だけで回る GPU 経路（send_rgba → receive_rgba など）の両方を測る。pre-push で vitest の bench と同じく merge-base と A/B 比較し、遅くなれば push を止める。`packages/native/bench/hot-path.mjs` は残す
- [ ] 今回固めた設計の型（判別共用体と reducer による状態遷移、Result の境界、副作用を明示する API、prefix-match の plugin、cfg 付きの `#[napi]` の禁止、spec 先行）にコードベースをそろえる。あわせて、#174 以降の PR で見つかった手順上の抜けを塞ぐ（[plan](superpowers/plans/2026-12-11-refactor-to-design-patterns.md)、[report](../reports/2026-12-11-design-pattern-audit.md)）
