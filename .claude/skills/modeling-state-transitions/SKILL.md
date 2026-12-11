---
name: modeling-state-transitions
description: Use when writing or changing code with a lifecycle or state machine — create / start / connect / attach / dispose / close / release, ref-counted or shared resources, handles that can go stale, async open/error/closed events — in TypeScript or Rust. Also when a `disposed` / `started` / `closed` boolean, a counter next to a set, a `T | undefined` field only set in some phases, or `this.state = …` assignments spread across methods appear, when adding a new state or transition, or when writing the Quint spec for such code.
---

# Modeling state transitions

## Overview

State is a discriminated union. Transitions are a pure reducer, and effects
are returned as data. When the set of transitions keeps growing, each edge is
a defined transition in a routing array.

The goal is that the state diagram can be read straight from the code:

- **States** are the union variants.
- **Edges** are the reducer `case`s, or the rows of the routing array.
- **Side effects** are the `Effect` variants, and only the driver runs them.

Related skills:

- `precise-type-modeling` owns type shapes.
- `branching-modeled-state-with-switch` owns how a union is consumed.
- `prefix-match-processor` owns the first-match runner reused in layer 3.
- `checking-lifecycles-with-quint` owns the spec.

## Layer 1 — the state's shape

1. Keep **one state field**: `#state` in a class, or `state` in a closure.
   Its type is a union with a string-literal tag (`kind`, or `phase`).
2. **Each variant carries exactly the data that exists in that phase.** For
   example, the transport, the queue and the connection set live inside the
   variants that own them. Only configuration that never changes stays
   outside the union.
3. **A sub-state is a variant, not a nullable field.** Write
   `{ kind: "closed" } | { kind: "failed"; error: Error }`, never
   `{ kind: "closed"; error: Error | undefined }`.
4. **Derive, don't duplicate.** For example, a count is `connections.size`. Do
   not keep a separate flag or counter that has to agree with the union.

## Layer 2 — a pure reducer with effects as data

Write these four parts:

```ts
type Event = { readonly kind: "attach"; readonly handle: HandleID } | { readonly kind: "detach"; readonly handle: HandleID } | { readonly kind: "release" };

type Effect = { readonly kind: "start"; readonly receiver: Receiver } | { readonly kind: "dispose"; readonly receiver: Receiver };

type Step = { readonly next: Phase; readonly effects: readonly Effect[] };

// Pure: no I/O, no mutation. The same input always gives the same output.
const reduce = (phase: Phase, event: Event): Step => { /* switch, see below */ };
```

The **driver** is the only impure part, and the only place that assigns the
state:

```ts
const runEffect = (effect: Effect): void => {
  switch (effect.kind) {
    case "start":
      effect.receiver.start();
      return;
    case "dispose":
      effect.receiver.dispose();
      return;
    default: {
      const _exhaustive: never = effect;
      throw new Error(`unhandled effect: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

// in the class / closure
dispatch(event: Event): void {
  const { next, effects } = reduce(this.#state, event);
  this.#state = next;
  for (const effect of effects) runEffect(effect);
}
```

The public methods (`connect`, `dispose`, `onError`, and so on) only build an
`Event` and call `dispatch`. **No guard reads the state outside the
reducer.** An `if (this.#state.kind !== "created") throw` in a public method
is a missing edge. Put the check in the reducer instead.

**When an effect produces a value the state needs** (opening a transport,
creating a receiver), split it into two steps:

1. The reducer returns an effect (`{ kind: "open" }`).
2. The driver runs it and dispatches a follow-up event that carries the
   result (`{ kind: "transport-ready"; transport }`).

The reducer then decides what that value means in the current state. If the
connection was closed in between, the transport is closed immediately.

Rules for the reducer:

- Build the next state with a new object (`{ ...phase, connections: … }`).
  Never mutate a field in place.
- "`start()` exactly once" holds because only the `idle → receiving` case
  returns `{ kind: "start" }`. It does not depend on a guard flag.
- Write the `never` default inline: `const _exhaustive: never = x`. Do not add
  an `unreachable()` / `unhandled()` / `assertNever()` helper.
- Test the reducer as a table, `(phase, event) → { next, effects }`, with no
  mocks. Test the driver once, for the order it runs effects in.

The same reducer in Rust is a `match` on the pair. The state moves in and the
next state moves out:

```rust
fn reduce(phase: Phase, event: Event) -> (Phase, Vec<Effect>) {
    match (phase, event) {
        (Phase::Idle { receiver }, Event::Attach(h)) => {
            (Phase::Receiving { receiver, connections: HashSet::from([h]) }, vec![Effect::Start])
        }
        (Phase::Receiving { receiver, mut connections }, Event::Detach(h)) => {
            connections.remove(&h);
            if connections.is_empty() { (Phase::Released, vec![Effect::Dispose(receiver)]) }
            else { (Phase::Receiving { receiver, connections }, vec![]) }
        }
        (phase, _) => (phase, vec![]), // every other pair: no transition
    }
}
```

## Layer 3 — defined transitions in a routing array (open/closed)

Keep the single-`switch` reducer while the edges are few and fixed. Switch to
routes when the state diagram keeps gaining edges, an edge needs several
lines, or edges are added by different features. This is the same threshold
as `prefix-match-processor`. After the switch:

- **Adding an edge** means writing one `defineTransition` and adding one row.
- **The reducer never changes.**

```ts
import { err, ok, type Result } from "neverthrow";

type Input = { readonly phase: Phase; readonly event: Event };

// The one interface every edge implements: the computation, not the behaviour.
interface Transition {
  run(input: Input): Result<Step, Input>;
}

type TransitionDefinition<From extends Phase["phase"], On extends Event["kind"]> = {
  readonly from: From;
  readonly on: On;
  // Narrowed: `phase` and `event` are already the matching variants.
  readonly to: (phase: Extract<Phase, { phase: From }>, event: Extract<Event, { kind: On }>) => Step;
};

const isFrom = <From extends Phase["phase"]>(phase: Phase, from: From): phase is Extract<Phase, { phase: From }> =>
  phase.phase === from;
const isOn = <On extends Event["kind"]>(event: Event, on: On): event is Extract<Event, { kind: On }> => event.kind === on;

export const defineTransition = <From extends Phase["phase"], On extends Event["kind"]>(
  definition: TransitionDefinition<From, On>,
): Transition => ({
  run(input) {
    const { phase, event } = input;
    if (!isFrom(phase, definition.from) || !isOn(event, definition.on)) return err(input);
    return ok(definition.to(phase, event));
  },
});
```

Each edge is a self-contained definition. The behaviour lives here, on the
definition side:

```ts
// transitions/start-on-first-attach.ts
export const startOnFirstAttach = defineTransition({
  from: "idle",
  on: "attach",
  to: (phase, event) => ({
    next: { phase: "receiving", receiver: phase.receiver, connections: new Set([event.handle]) },
    effects: [{ kind: "start", receiver: phase.receiver }],
  }),
});
```

The routing array is the state diagram, and it is the only place that lists
edges:

```ts
// transitions/index.ts is a module with logic, not a barrel
const TRANSITIONS = [startOnFirstAttach, joinWhileReceiving, leaveWhileReceiving, releaseIdle, releaseReceiving] as const;
const route = createRunner(TRANSITIONS);
```

`createRunner` is the first-match runner from `prefix-match-processor`.
Import it from the package's one shared runner module; in
`packages/renderer` that is `src/frame-source/runner.ts`. Do not re-implement
it as a local `for` loop.

**Every legal pair is a row, including no-ops.** When an event may arrive
late and should change nothing (a stale `opened` after `closed`, a double
`dispose`), add an explicit edge that keeps the state:
`defineTransition({ from: "closed", on: "opened", to: (phase) => ({ next: phase, effects: [] }) })`.

In the driver, `.match` the route result exactly once. An unmatched pair is
always a bug, so throw a named error class. Never decide "ignorable" by the
event's kind in the driver. If you do, a forgotten edge (for example,
`errored` while `paused`) is silently dropped instead of failing a test.

Neverthrow stays internal (`consuming-results-at-api-boundaries`).

The same idea applies wherever there is a family of variants with one
interface. Genovese uses it this way: `defineTranscodeTarget`,
`defineBlendMode`, `defineFootageKind`, and so on.

- A `defineX` fixes the interface and returns the definition unchanged.
- Each variant is its own module.
- A `const X_LIST = [...] as const` registers them.
- The engine only knows the interface.

## Layer 4 — reading, identity and the spec

- **Display text** comes from `describe(state): string`, a `switch` on the
  state. Never store a separate status string.
- **Stale handles** compare identity. A handle keeps the entry it was created
  for, and it acts only while `map.get(key) === entry`. It never acts by key
  alone.
- **The Quint spec** uses the same names as the code:
  - one sum-type constructor per variant, for example
    `type Phase = Idle | Receiving(Set[int]) | Released`
  - one action per transition definition (or reducer case), named after it
  - effects recorded as ghost state, so invariants such as "`start` happens
    exactly once per receiver" can be stated directly

## Quick reference

| You are about to write | Write instead |
| --- | --- |
| a `disposed` / `started` / `closed` boolean | a variant (`{ kind: "open" } \| { kind: "disposed" }`) |
| `#transport: T \| undefined` next to `#state` | `transport: T` inside the variants that have it |
| `{ kind: "closed"; error: Error \| undefined }` | a `closed` variant and a `failed { error }` variant |
| `this.#state = …` inside several methods | `dispatch(event)`: `reduce` returns `{ next, effects }` |
| `receiver.start()` inside a transition `case` | return `{ kind: "start" }` and let the driver run it |
| a new edge added to a growing `switch` | `defineTransition({ from, on, to })` plus one row in `TRANSITIONS` |
| a `unreachable(x)` / `assertNever(x)` helper | `const _exhaustive: never = x` inline |
| `if (this.#state.kind !== "created") throw` in a public method | an edge (or its absence → throw) in the reducer |
| storing an effect's return value (`this.#transport = open()`) | an effect, then a follow-up event carrying the value |
| a driver that ignores unmatched events by kind (`isLateEvent`) | an explicit no-op row for each legal late event; unmatched → throw |
| a local `for` loop over `TRANSITIONS` | the shared `createRunner` |
| a stored `status = "Connected"` | `describe(state)` |
| a stale handle calling `map.delete(key)` | compare its entry to `map.get(key)` first |

## Common mistakes

- **Making the union, then keeping the real data in sibling `| undefined`
  fields.** The tag stops determining what exists.
- **Running I/O inside the reducer "just this once".** After that, the reducer
  cannot be table-tested and its effects cannot be ordered.
- **Deciding inside a defined transition whether a later edge should run.**
  Each edge matches its own `from` and `on`, and nothing else. When more than
  one edge can match the same pair, order the rows most specific first.
- **A `Map<"from:on", fn>` instead of defined transitions.** A map cannot
  narrow `phase` / `event` for the `to` function, and it cannot carry guards.
