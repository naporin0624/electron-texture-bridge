---
paths:
  - 'packages/*/mutator.accepted.json'
  - 'packages/*/src/**/*.ts'
---

# never-default の mutant を accept する前に

`switch` の `default: { const _: never = x; ... }` に出る mutant（never-default）は、型の上では届かないので「等価」として `mutator accept` したくなる。accept する前に、次の 2 つを確かめる。

1. **その値が公開入力から届くか。** 公開 API のオプション（例: `mode`）、IPC で受け取る値、native から返る値、JSON を parse した値は、型と違う値が実行時に届く。内部の reducer だけが作る値なら届かない。
2. **届くなら、入口で実行時に検証しているか。** 検証がなければ、生き残った mutant は本物のバグを指している。accept せず、検証を足して mutant を潰す（#212 で accept した mutant の先に #214 のバグがあった）。

accept するときは `--reason` に確かめた結果を書く。

```bash
# 内部の値: 公開入力から届かない
pnpm --filter ./packages/<pkg> exec mutator accept <key> --reason "never-default: SlotPhase is built only by the reducer; not reachable from public input"

# 公開入力から届くが、入口で検証している
pnpm --filter ./packages/<pkg> exec mutator accept <key> --reason "never-default: mode comes from public options; validated at runtime in createX (throws TypeError)"
```

`mutator` / `mutation-test-loop` の skill は `mutator init-skill` のコピーなので、この手順はそちらには書かない。
