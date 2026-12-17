## project setup rules

- pnpm で setup すること
- pnpm fmt で pnpm oxlint, pnpm oxfmt --write を実行すること
- pnpm lint で pnpm oxlint, pnpm oxfmt --check を実行すること
- `@typescript/native-preview` を利用すること
- 実装をする前にライブラリについて知らないことがある時は context7, web で調査してから進めること。
- vitest を利用した TDD で実装すること
- husky で commit 時に lint, typecheck を実行すること
- 実装は小さいタスクに分けて実装すること
- 実装が終わったら difit は起動せず、次の流れで進めてよい
    1. e2e で動作を確かめる（electron app を起動したら必ず process kill すること）
    2. review agent に review させる
    3. review agent の判定が ready なら、PR 作成・CI 通過確認のうえ merge まで自動で進めてよい
    4. ready でなければ指摘を直して 1 からやり直す。判断に迷う指摘や要件の変更が絡むものは私に確認すること
    5. merge されたら（`gh pr view` が `MERGED` を返してから）その PR の worktree・local branch・remote branch を消すこと。手順は `.claude/skills/cleaning-up-merged-branches/SKILL.md`。ストレージを節約するため、残っている merge 済みのものもあわせて消す
- review で繰り返し受けた内容は rules, skills にすることで永続化して
    - review の内容はまず memory に記憶して繰り返し指摘されるものは skills にすること
- electron app を起動したら必ず process kill すること
- user がやりたいことは GitHub issue に書いていく（`filing-issues` skill）。`tasks.md` / `docs/task.md` は廃止した


## coding rules

- あなたは実装計画、ステークホルダーである私に対して要件のブレがなくなるまで AskUserQuestion で質問することに努め、実装は subagent に任せること
- 関数は単一責任で実装すること
- 同時に命令が複数来た時は Task で優先順位をつけて subagent に実装を任せること
- session 中に見つけた、今のタスクの範囲外の問題や本題から逸れた話題は、その場で手を付けずまず issue にすること。大きいものは親 issue を作って sub-issue でまとめること。issue に着手するときは確認せずに fork session を起動して進めること（手順は `filing-issues` skill）
    - fork は subagent を起動できないので review agent を回せない。fork には「PR を作って CI を通すところまで。merge も auto-merge もしない」と指示する
    - fork が PR を作ったら、親 session が review agent に review させ、ready なら親 session が merge と後片付け（worktree・branch の削除）をする
    - review agent が ready と判定したら、親 session が PR に `review: ready` ラベルを付けてから merge する（`gh pr edit <n> --add-label "review: ready"`）。fork はこのラベルを付けない。ラベルの後に中身を変える push をしたら、ラベルを外して review をやり直す
    - `.claude/hooks/merge-gate.sh`（PreToolUse）が `gh pr merge` を見て、`review: ready` ラベルのない PR の merge を止める。merge は script に包まず、前に `VAR=` や `cd` を付けず、PR の番号か URL を付けて `gh pr merge <n>` で打つ（branch 名や引数なしは止められる）。hook が見るのは Bash に直接書いた `gh pr merge` だけで、hook 自体が失敗しても merge は止まる（`onFailure: block`、Claude Code v2.1.295 以降）
    - Windows の native（`packages/native/cpp/win/**`、`packages/native/src/win/**`）を変える PR は、head の commit で platform-smoke が green になっていることも merge の条件にする（同じ hook が確かめる）。platform-smoke は手動でだけ起動する（`gh workflow run platform-smoke.yml --ref <branch>`）

## spec-driven development (Quint + mutator)

Quint と mutator を使った spec 駆動で開発を進めること。

- 仕様を固める時は Quint を使うこと
    - 状態やライフサイクルを持つ機能（open / close / dispose、forward の登録、フレームの fan-out、保留フレーム、resize のロールバック、後から届く Electron イベントなど）は、実装の前に `specs/*.qnt` に仕様と不変条件を書く
    - `pnpm exec quint run specs/<name>.qnt --invariant=<inv>` で反例を探す。反例は vitest で再現できたときだけバグとして扱う
    - Quint で見つかったバグは、今のタスクで直すかどうかに関係なく全部 issue にする。1 件ずつ立て、複数なら親 issue と sub-issue でまとめる（`filing-issues` skill）。本文には spec ファイル・invariant 名・反例のトレース・再現した vitest を書く。同じ PR で直す場合も issue を立ててから `Closes #N` する
    - 修正した時は、対応する spec も同じ PR で直して不変条件が通ることを確かめる
    - 手順は `checking-lifecycles-with-quint` skill に従う
- TDD の網羅性を見る時は mutator を使うこと
    - vitest で TDD したあと、変更したパッケージで mutator を実行し、生き残った mutant をテストで潰す
    - monorepo なので root ではなくパッケージで実行する（例: `pnpm --filter ./packages/renderer exec mutator --since origin/main`）。config は `packages/renderer/mutator.config.ts` のようにパッケージごとにある
    - renderer で mutator を実行する前に core をビルドする（`pnpm --filter ./packages/core build`）。ビルドしないと mutator の型検査が core の型を解決できず、型の合わない mutant が CompileError にならずに生き残りとして出る
    - 等価な mutant は `mutator accept <key> --reason "..."` で記録する
    - 網羅的な switch の `default: { const _exhaustive: never = ...; throw ... }` は accept せず、`// mutator-disable: <理由>` と `// mutator-enable` で default 節を囲む。accept の key は行に紐づくので、ファイルを編集するたびに外れる。コメントはコードと一緒に動く。理由には、その union がどこで作られるか（公開の入力では作れないこと）と、TS が case の漏れを弾くことを書く
    - 手順は `mutator` / `mutation-test-loop` skill に従う。これらの skill は `mutator init-skill` のコピーなので直接編集しない。mutator を更新したら root の `.claude/skills` に取り直す（`pnpm --filter ./packages/core exec mutator init-skill --force --dir ../../.claude/skills`）
- Rust（`packages/native`）の網羅性は cargo-mutants で見ること（mutator は TypeScript だけが対象）
    - `cargo install --locked cargo-mutants` で入れ、repo の root で `cargo mutants -j 4` を実行する。config は `.cargo/mutants.toml`
    - 既定の対象は OS に依存しないモジュール（`js_args` / `js_dispatch` / `pixel_format` / `preview_gate` / `push_delivery` / `push_rejection` / `receiver_phase` / `receiver_slot` / `rgba_layout` / `sender_list` / `sender_phase` / `types`）。`src/mac/` と `src/win/` は、その OS で `-f` を付けて実行する（`-f` は既定の対象に足される。コマンドは config のコメント）。別の OS で実行すると、コンパイルされないコードの mutant が missed として出る
    - `src/lib.rs`（napi の配線）は、macOS では `packages/native/tests/addon.rs` が `cargo build --lib` で作った addon を Electron で読み込み、`tests/addon/main.cjs` の検査を回す。Syphon の server 探索は main thread の CFRunLoop で動くので、plain Node ではなく Electron を使う。Electron は `packages/example` のものを使うので、先に `pnpm install` が要る。`cargo test` のたびに Electron が数秒起動し、終わると自分で exit する（時間切れなら test が kill する）。この test はローカル専用。CI・platform-smoke・publish は `cargo test --lib` で unit test だけを回し、hosted runner では Electron を起動しない。cargo-mutants は mutant ごとに `cargo test` 全体を回すので、lib.rs を対象にしない実行では `--cargo-test-arg=--lib` を付けると Electron を起動しない分だけ速い
    - 結果は `mutants.out/`（`missed.txt` が生き残り）。生き残りは cargo test で潰す。等価なものは `.cargo/mutants.toml` の `exclude_re` に理由のコメント付きで足す
    - mac / win のランナーは高いので CI では回さない。Linux ではこの crate が型検査を通らないので、ローカルで回す

## ref repository

ここに書かれているリポジトリには gh コマンドで参照し、既存実装を参照する前に ref repository の内容を先に探すこと
issue, .claude/rules, skills やコードが参考になる。

<--- ここから --->
electron としてはこちらが参考になる
https://github.com/swanpute/request-invite-system/tree/main/packages/electron
https://github.com/naporin0624/Cannelloni
VJ システムとしてはこちらが参考になる
https://github.com/naporin0624/Genovese
<--- ここまで --->
## comment rules
- `<--- ここから --->` `<--- ここまで --->` と書かれている場合はその範囲は commit しないこと

## resources rules
- mockup 用の画像が必要な時は Codex CLI の組み込み画像生成スキル `$imagegen` を使うこと
- 使い方:
    - headless（推奨）: `codex exec "<生成したい画像の説明> $imagegen"`
    - 対話: `codex "<説明> $imagegen"`
    - 参照画像を渡す: `codex -i ref.png "<説明> $imagegen"` / `codex --image a.png,b.jpg "<説明>"`
- モデルは `gpt-image-2`。生成画像は `~/.codex/generated_images/`（`$CODEX_HOME/generated_images/`）に保存される
- 出力先パス・サイズ・品質・透過・枚数は プロンプト内に自然言語で指定する（`--out`/`--size` 等のフラグは不要）
- 用途: アイコン・バナー・イラスト・スプライト・プレースホルダ等のモックアップ素材


### Native Addon Build Prerequisites

**macOS:** Build Syphon.framework from the git submodule:
```bash
cd vendor/syphon-src
xcodebuild -project Syphon.xcodeproj -scheme Syphon -configuration Release \
  -derivedDataPath build ONLY_ACTIVE_ARCH=NO BUILD_LIBRARY_FOR_DISTRIBUTION=YES
cp -R build/Build/Products/Release/Syphon.framework ../Syphon.framework
```

**Windows:** Clone Spout2 SDK into vendor (directory structure must be preserved for relative includes):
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

## Architecture: Data Flow

```
OffscreenBrowserWindow (useSharedTexture: true)
  → WebGL/Canvas rendering in Web Worker
  → paint event fires with textureInfo (IOSurface / NT Handle)
  → TextureSender.send() / sendSurface() — zero-copy GPU share
  → Syphon Server (macOS) or Spout Sender (Windows)
  → External VJ apps receive texture
```

The key insight: Electron 40's `sharedTexture` paint event provides a GPU texture handle directly — the native addon passes this handle to Syphon/Spout without ever reading pixels back to CPU.

## Native Addon Layering

```
JavaScript API (packages/native/src/lib.rs via napi-rs)
  → Platform module (src/mac/mod.rs or src/win/mod.rs)
    → FFI declarations (src/mac/ffi.rs or src/win/ffi.rs)
      → C++/ObjC++ bridge (cpp/mac/syphon_bridge.mm or cpp/win/spout_bridge.cpp)
        → Vendor SDK (Syphon.framework or SpoutDX)
```

`build.rs` resolves `vendor/` paths relative to workspace root (two directories up from `packages/native/Cargo.toml` via `CARGO_MANIFEST_DIR`). The `cpp/` directory is crate-root relative since Cargo sets CWD to `packages/native/`.

## Release (release-please)

- Uses `release-please` with `linked-versions` plugin — all three packages share the same version
- Config: `release-please-config.json`, manifest: `.release-please-manifest.json`
- **Path-based detection:** release-please only creates a release PR when Conventional Commits (`fix:`, `feat:`, etc.) touch files **inside** a configured package path (`packages/native/`, `packages/core/`, `packages/renderer/`). Changes to root-level files (`.github/workflows/ci.yml`, root `package.json`, etc.) are **ignored** and will not trigger a release PR.
- To trigger a release for CI-only or root-level fixes, make a change (e.g. bump comment or changelog entry) inside one of the package directories, or create the release PR manually.
- **Commit types decide the release notes.** Dev-only tooling (benches, CI, test helpers) is `bench:` / `chore:` / `test:` / `ci:`, never `feat(bench)`: `changelog-sections` hides those types. A change that adds public API is `feat:`, even when it also fixes something.
- **Clean the release PR body right before merging it.** PRs are merged with merge commits, so a single-commit PR appears twice (branch commit + merge commit), and `BEGIN_COMMIT_OVERRIDE` does not work with plain merges. release-please builds each GitHub Release from the merged release PR's body and rewrites that body on every push to main, so run this as the last step before the merge (`CHANGELOG.md` files on the release branch stay as generated):
  ```bash
  gh pr view <n> --json body -q .body > /tmp/release-body.md \
    && pnpm exec tsx scripts/release/clean-release-notes.mts --to-features "report natively dropped push frames" < /tmp/release-body.md > /tmp/release-clean.md \
    && gh pr edit <n> --body-file /tmp/release-clean.md
  ```
  Keep the steps joined with `&&` through files, not a pipe: in a pipe `gh pr edit` still runs when the cleaner refuses (exit 1) and would replace the body with empty input.

## Workflow: Before Starting Implementation

Before writing any new code, check the open GitHub issues (`gh issue list`) for planned work. An issue may link to a detailed plan document in `docs/superpowers/plans/`. If the work you're about to do is already planned there, follow the existing plan rather than designing from scratch. New work and wishes go into issues, not into a task file.

