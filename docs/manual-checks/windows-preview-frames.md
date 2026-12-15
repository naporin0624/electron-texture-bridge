# Windows 実機での forwardPreviewFrames 確認手順（#355）

`TextureBridge.forwardPreviewFrames` は macOS では end to end で確かめていますが、Windows ではまだです。Windows ではネイティブのプレビュー tap が Spout の送信と同じ GPU 処理の中で縮小し（CopySubresourceRegion → GenerateMips → 枠を覆う mip level）、`consumePreviewFrames` に届けます。この経路を、実際の Windows 機で Electron を動かして確かめます。

example の確認モード（`PREVIEW_CHECK=1`）を使います。このモードでは、決まった模様を描く source bridge を 1 つと、確認用のウィンドウを 1 つだけ開きます。

- source の模様：
  - 左上が赤、右上が緑、左下が青、右下が白です。
  - 左上の角に黒い四角（マーカー）と「TOP-LEFT」の文字があり、中央の黒い箱にフレーム番号が出ます。
- 確認ウィンドウ：
  - 届いたサムネイルと期待する模様を、同じ大きさで並べて表示します。
  - 色と向きを 7 か所で調べた結果（Probes）を出します。
  - 届いたサイズが、このプラットフォームで届くべきサイズと合うか（Windows では枠を覆う 2 のべき乗の mip level）を出します。
  - 上の結果をまとめた判定（`PASS` / `FAIL`）を、見出しの横に出します。

## 準備

- Windows 10 / 11（x64）。GPU があるもの（実機）
- Node.js 22 以上、pnpm、Rust（`x86_64-pc-windows-msvc`）、Visual Studio Build Tools（C++）
- 表示の拡大率は 100% から始めます。150% などでの確認は、下の「拡大率を変えて確認する」で行います。

```powershell
git clone https://github.com/naporin0624/electron-texture-bridge.git
cd electron-texture-bridge
git checkout main   # この手順が入った commit 以降
```

Spout2 SDK を `vendor/` に入れます（CLAUDE.md の手順と同じです。Git Bash で実行します）。

```bash
git init _tmp
git -C _tmp remote add origin https://github.com/leadedge/Spout2.git
git -C _tmp fetch --depth 1 origin 6b68a5b4fdeca6130b851e5f9366467a844860e5
git -C _tmp checkout --detach FETCH_HEAD
mkdir -p vendor/Spout2
cp -r _tmp/SPOUTSDK/SpoutDirectX vendor/Spout2/SpoutDirectX
cp -r _tmp/SPOUTSDK/SpoutGL vendor/Spout2/SpoutGL
rm -rf _tmp
```

依存を入れて、native・core・renderer をビルドします。

```powershell
pnpm install
pnpm build
```

## 起動

```powershell
pnpm --filter @napolab/texture-bridge-example dev:preview-check
```

「Preview Check (forwardPreviewFrames)」というウィンドウが 1 つ開きます。このウィンドウを閉じると app も終わります。

## 確認すること

各手順の後は、1〜2 秒待ってから見ます。判定と Probes は 1 秒ごとに更新されます。

| # | 操作 | 期待する結果 |
|---|---|---|
| 1 | 起動したまま待つ | 見出しの判定が `PASS`。source `1280x720`、bounds `384x216`、expected `640x360`、received `640x360`。fps は 30 前後。Status log に `registered preview 384x216 (active: true)` と `status: ok` が出る |
| 2 | 目で見る | サムネイルと右の expected が同じ並び（左上が赤・右上が緑・左下が青・右下が白）。黒いマーカーと「TOP-LEFT」が左上にある。赤と青が入れ替わっていない（BGRA のままではない）。上下・左右が反転していない |
| 3 | bounds `160x90` →「Set bounds」 | `PASS`。expected `160x90`、received `160x90`。log に `registered preview 160x90` と `status: ok` |
| 4 | bounds `512x512` →「Set bounds」 | `PASS`。expected と received が `640x360`（縦横比は変わらず、枠を覆う mip level） |
| 5 | bounds `4096x4096` →「Set bounds」 | `PASS`。expected と received が source と同じ `1280x720`（拡大しない） |
| 6 | bounds を `384x216` に戻し、source `1920x1080` →「Resize source」 | `PASS`。source `1920x1080`、expected `480x270`。log に `source resized to 1920x1080`。`preview-unavailable` が出ない |
| 7 | source `721x403`（奇数）→「Resize source」 | `PASS`。expected と received が 1 px 以内で一致。サムネイルの模様が崩れていない |
| 8 | source `640x480`（4:3）→「Resize source」 | `PASS`。サムネイルも 4:3 になる |
| 9 | 「Close and reopen window」 | ウィンドウが閉じて、新しいウィンドウが開く。新しいウィンドウでも `PASS` で、frames が増え続ける。ターミナルにエラーが出ない |
| 10 | 9 を 5 回ほど繰り返す | 毎回 `PASS`。ターミナルに `MaxListenersExceededWarning` やエラーが出ない。タスクマネージャーで Electron のメモリが増え続けない |
| 11 | 確認ウィンドウを閉じる | app が終わり、Electron のプロセスが残らない（タスクマネージャーで確認） |

### 拡大率を変えて確認する

Windows の「設定 → ディスプレイ → 拡大/縮小」を 150% にして app を起動し直し、1〜9 をもう一度行います。拡大率が分数のときは、ウィンドウが要求より 1 px 大きいフレームを描くことがあるので、サイズは 1 px までの差を許しています。2 px 以上ずれたら `FAIL (size)` になります。

### FAIL のときに見るところ

- **赤と青が入れ替わる**：Probes の「top-left quadrant is red」と「bottom-left quadrant is blue」が FAIL になります。preview の readback が BGRA のまま届いています（`packages/native/cpp/win/spout_bridge.cpp` の preview 経路）。
- **上下が反転する**：「marker is in the top-left corner」と「no marker in the bottom-left corner」が FAIL になります。
- **サイズだけ FAIL**：mip level の選び方（`spout_preview_pick_mip`）か、`pixelExact` の DIP 計算を疑います。
- **`status: preview-unavailable` が出る**：tap を張れていません。ターミナルのエラーと、続く `status:` の行を記録します。
- **サムネイルが出ない、fps が 0**：Status log とターミナルの出力を記録します。

## #355 に書くこと

次をコピーして #355 にコメントします。

```markdown
### Windows 実機での forwardPreviewFrames 確認

- 確認した commit: <git rev-parse --short HEAD>
- OS / GPU / ドライバ: <例: Windows 11 23H2 / RTX 3060 / 560.94>
- 表示の拡大率: 100% / 150%
- Electron: <ターミナルの "[example] Electron: x.y.z">

| # | 100% | 150% | メモ |
|---|---|---|---|
| 1 起動直後 | PASS / FAIL | PASS / FAIL | |
| 2 目視（色・向き） | | | |
| 3 bounds 160x90 | | | |
| 4 bounds 512x512 | | | |
| 5 bounds 4096x4096 | | | |
| 6 source 1920x1080 | | | |
| 7 source 721x403 | | | |
| 8 source 640x480 | | | |
| 9 close / reopen | | | |
| 10 reopen x5 | | | |
| 11 終了 | | | |

<FAIL があれば、そのときのスクリーンショット、Status log、ターミナルの出力>
```

すべて PASS なら #355 を閉じます。FAIL があれば、1 件ずつ別の issue にして #355 からリンクします。
