# Commit の type

Conventional Commits の type は、その commit が変えたものに合わせる。release-please は type から CHANGELOG と version を決めるので、type がずれると CHANGELOG もずれる。

## `src/` の等価な変更は `refactor:` の commit に分ける

テストを足す PR（`test:`）の途中で、`src/` の動きを変えない簡略化をしたくなったら、`test:` の commit に混ぜず、別の `refactor:` commit にする（#211、#213 で `src/discovery.ts`、`src/client/multi-dispatcher.ts` の簡略化が `test:` に入っていた）。

```bash
git add packages/renderer/src/__tests__/discovery.test.ts
git commit -m "test(renderer): pin discovery's empty-list case"

git add packages/renderer/src/discovery.ts
git commit -m "refactor(renderer): simplify discovery's filter"
```

- 動きが変わるなら `fix:` か `feat:` にする。等価かどうか迷ったら、等価ではないものとして扱う。
- 公開 API を足す変更は `fix:` ではなく `feat:` にする（#228 は API の追加が Bug Fixes に載った）。
- dev 用のもの（bench、CI、テスト用の補助）は、パッケージの中にあっても `feat:` にしない。`chore:` / `test:` / `ci:` にする（#193 の `feat(bench)` が native の Features に載った）。
- `build:` は release notes の「Build System」に載り、release PR も作る。公開する package の manifest（`engines`、`exports`、`files` など）や配布物の作り方が変わり、利用者に見える変更に使う（#352 の `engines.node >=20`）。利用者に見えない dev 用の build 設定は `chore:` にする。
