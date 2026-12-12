// Model of `TextureReceiver`'s push lifecycle in packages/native/src/lib.rs
// (with the pure reducer in packages/native/src/receiver_phase.rs and the
// push sink's per-frame decisions in packages/native/src/push_delivery.rs):
//
//   ReceiverPhase = Polling | Pushing(sub) | Stopped
//   ReceiverEvent = Subscribe | Unsubscribe | Subscribed | Stop
//
// Phases have the code's names. Each code effect that touches native state is
// split into the ordered steps the driver runs, so the push thread can
// interleave between them:
//
//   code effect (receiver_phase.rs) | spec steps
//   --------------------------------+---------------------------------------------
//   Create(callback)                | Create (nondet: ok → Subscribed; fails → later steps dropped, phase stays Polling)
//   Install                         | Install(sub)
//   Retire(sub)                     | ClearCallback(sub) → AbortTsfn(sub) → CloseCell(sub)
//   Discard(sub)                    | AbortTsfn(sub) → CloseCell(sub)
//   Shutdown { receiver, Some(sub) }| Retire(sub) steps → DestroyNative
//   Shutdown { receiver, None }     | DestroyNative
//   RejectStopped                   | the `subscribe` / `unsubscribe` guards (no state change)
//
// `subscribe` is `Subscribe`: the reducer keeps (or returns to) Polling and
// emits [Retire(old)?, Create]. `Create` builds the TSFN and the Open cell
// and dispatches `Subscribed` within the same effect; if it fails
// (`PushSubscription::new` errors) the driver's `try_for_each` stops and the
// phase stays Polling. Because `Subscribed` is dispatched synchronously from
// `Create`, the phase it meets is always Polling: the `Pushing + Subscribed`
// and `Stopped + Subscribed` (→ Discard) rows are defensive. They are modelled
// in `subscribed` below but unreachable here, as in the code.
//
// The reducer assigns the next phase first; the driver then runs the steps
// one by one (`advance`). The native push thread (`push`) may run between any
// two steps, but `set_frame_callback(None)` and `destroy()` are barriers:
// once they return, no sink call is running or can start (the C side takes
// the callback mutex / joins the push worker). JS-thread work (`consume`, a
// public call) cannot interleave with a public call's steps.
//
// The pending cell shared with the push thread is `Open(handles) | Closed`.
// A push into a Closed cell closes its own handle; a failed `tsfn.call`
// takes the handle back out of the cell before closing it.
//
//   invariant                      | correct | bug module
//   -------------------------------+---------+-----------------------------------
//   everyHandleClosedOnce (leak)   | holds   | bugDrainBeforeAbortNoClosedCell
//   everyHandleClosedOnce (double) | holds   | bugCloseWithoutTake
//   noSinkAfterStop                | holds   | bugStopLeavesSink
//   noSubscriptionWithoutReceiver  | holds   | bugDestroyFirst (design rule, see DESTROY_FIRST)
//   destroyAfterTeardown           | holds   | bugDestroyFirst (design rule, see DESTROY_FIRST)
//
// The leak needs both flips of bugDrainBeforeAbortNoClosedCell. Each alone
// keeps everyHandleClosedOnce (modules drainBeforeAbortOnly / noClosedCellOnly
// hold): with drain-first alone a late push finds the cell Closed and closes
// its own handle; with an Open-but-empty cell alone the ClearCallback barrier
// already ran, so no push can land after the drain. The Closed cell is
// defence in depth behind the native barrier.
//
// Holds (expect "[ok] No violation found"):
//   for inv in everyHandleClosedOnce noSinkAfterStop noSubscriptionWithoutReceiver destroyAfterTeardown; do
//     pnpm exec quint run specs/texture_receiver_push.qnt --main=correct \
//       --invariant=$inv --max-steps=12 --max-samples=30000 --seed=1; done
//   for m in drainBeforeAbortOnly noClosedCellOnly; do
//     pnpm exec quint run specs/texture_receiver_push.qnt --main=$m \
//       --invariant=everyHandleClosedOnce --max-steps=12 --max-samples=30000 --seed=1; done
//
// Violated (expect "[violation] Found an issue"):
//   pnpm exec quint run specs/texture_receiver_push.qnt --main=bugDrainBeforeAbortNoClosedCell --invariant=everyHandleClosedOnce --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_receiver_push.qnt --main=bugCloseWithoutTake --invariant=everyHandleClosedOnce --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_receiver_push.qnt --main=bugStopLeavesSink --invariant=noSinkAfterStop --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_receiver_push.qnt --main=bugDestroyFirst --invariant=noSubscriptionWithoutReceiver --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_receiver_push.qnt --main=bugDestroyFirst --invariant=destroyAfterTeardown --max-steps=12 --max-samples=30000 --seed=1
module texture_receiver_push {
  // Retire drains the pending cell before aborting the TSFN and clearing the
  // callback. Correct: false (clear → abort → close).
  const DRAIN_BEFORE_ABORT: bool
  // CloseCell switches the cell to Closed. False: it leaves an empty Open cell
  // (the old `Vec<u64>` + no state). Correct: true.
  const CLOSED_CELL: bool
  // A failed `tsfn.call` takes the handle back out of the cell before closing
  // it. Correct: true.
  const TAKE_BEFORE_CLOSE: bool
  // stop() clears the native callback and destroys the native receiver.
  // False: it only aborts the TSFN and closes the cell, leaving the native
  // side to `Drop`. Correct: true.
  const STOP_DESTROYS: bool
  // stop() destroys the native receiver before retiring the subscription (the
  // old field-drop-order reliance). Correct: false.
  //
  // Not observably harmful today: the real `destroy()` itself shuts the push
  // path down under the callback mutex (mac) / joins the push worker (win)
  // before returning, so a destroy-first stop pushes no frame after it returns
  // and leaks nothing (bugDestroyFirst keeps noSinkAfterStop and
  // everyHandleClosedOnce). The two
  // invariants this flips, noSubscriptionWithoutReceiver and
  // destroyAfterTeardown, encode a design rule: a live TSFN never outlives the
  // native receiver that feeds it, and teardown order lives in the effect
  // list rather than in what `destroy()` happens to do.
  const DESTROY_FIRST: bool

  pure val NONE = -1
  pure val MAX_SUBS = 2
  pure val MAX_HANDLES = 4
  pure val SUBS = 0.to(MAX_SUBS - 1)
  pure val HANDLES = 0.to(MAX_HANDLES - 1)

  type ReceiverPhase = Polling | Pushing(int) | Stopped
  type Cell = Open(Set[int]) | Closed
  type Effect = Create | Install(int) | ClearCallback(int) | AbortTsfn(int) | CloseCell(int) | DestroyNative

  type State = {
    phase: ReceiverPhase,
    effects: List[Effect], // the current public call's steps not yet run
    sink: int, // subscription the native callback feeds (NONE = cleared)
    nativeAlive: bool,
    tsfnAlive: int -> bool,
    cells: int -> Cell,
    nextSub: int,
    nextHandle: int,
    // ghosts
    closedCount: int -> int,
    consumed: Set[int],
    pushedAfterStop: bool,
    destroyedBeforeTeardown: bool,
  }

  var s: State

  pure def quiet(st: State): bool = st.effects.length() == 0

  pure def stopReturned(st: State): bool = match st.phase {
    | Stopped => quiet(st)
    | Polling => false
    | Pushing(_) => false
  }

  // ---- reducer: next phase + ordered effects ----

  pure def retireEffects(sub: int): List[Effect] =
    if (DRAIN_BEFORE_ABORT) [CloseCell(sub), AbortTsfn(sub), ClearCallback(sub)]
    else [ClearCallback(sub), AbortTsfn(sub), CloseCell(sub)]

  pure def destroyEffects: List[Effect] = if (STOP_DESTROYS) [DestroyNative] else []

  pure def discardEffects(sub: int): List[Effect] = [AbortTsfn(sub), CloseCell(sub)]

  // Subscribe: Polling + Subscribe → Polling [Create];
  //            Pushing(old) + Subscribe → Polling [Retire(old), Create].
  pure def subscribeEffects(phase: ReceiverPhase): List[Effect] = match phase {
    | Polling => [Create]
    | Pushing(old) => retireEffects(old).concat([Create])
    | Stopped => []
  }

  // Subscribed(sub), dispatched by a successful Create.
  pure def subscribed(phase: ReceiverPhase, sub: int): { phase: ReceiverPhase, effects: List[Effect] } = match phase {
    | Polling => { phase: Pushing(sub), effects: [Install(sub)] }
    | Pushing(old) => { phase: Pushing(sub), effects: retireEffects(old).concat([Install(sub)]) }
    | Stopped => { phase: Stopped, effects: discardEffects(sub) }
  }

  pure def unsubscribeEffects(phase: ReceiverPhase): List[Effect] = match phase {
    | Polling => []
    | Pushing(old) => retireEffects(old)
    | Stopped => []
  }

  pure def stopEffects(phase: ReceiverPhase): List[Effect] = match phase {
    | Polling => destroyEffects
    | Pushing(sub) =>
      if (not(STOP_DESTROYS)) [AbortTsfn(sub), CloseCell(sub)]
      else if (DESTROY_FIRST) destroyEffects.concat(retireEffects(sub))
      else retireEffects(sub).concat(destroyEffects)
    | Stopped => []
  }

  // ---- effects (driver) ----

  pure def closeHandle(st: State, h: int): State =
    { ...st, closedCount: st.closedCount.setBy(h, n => n + 1) }

  pure def closeAll(st: State, hs: Set[int]): State = hs.fold(st, (acc, h) => closeHandle(acc, h))

  pure def isOpen(c: Cell): bool = match c {
    | Open(_) => true
    | Closed => false
  }

  // `createOk` is only read by Create: `PushSubscription::new` can fail.
  // Create runs the nested `Subscribed` dispatch's steps before the rest.
  pure def runEffect(st: State, e: Effect, createOk: bool): State = match e {
    | Create =>
      if (not(createOk)) { ...st, effects: [] }
      else {
        val sub = st.nextSub
        val created = {
          ...st,
          nextSub: sub + 1,
          tsfnAlive: st.tsfnAlive.set(sub, true),
          cells: st.cells.set(sub, Open(Set())),
        }
        val r = subscribed(st.phase, sub)
        { ...created, phase: r.phase, effects: r.effects.concat(st.effects) }
      }
    | Install(sub) => { ...st, sink: sub }
    | ClearCallback(sub) => if (st.sink == sub) { ...st, sink: NONE } else st
    | AbortTsfn(sub) => { ...st, tsfnAlive: st.tsfnAlive.set(sub, false) }
    | CloseCell(sub) => match st.cells.get(sub) {
      | Open(hs) => closeAll({ ...st, cells: st.cells.set(sub, if (CLOSED_CELL) Closed else Open(Set())) }, hs)
      | Closed => st
    }
    | DestroyNative => {
      ...st,
      nativeAlive: false,
      sink: NONE,
      destroyedBeforeTeardown: st.destroyedBeforeTeardown
        or SUBS.exists(sub => st.tsfnAlive.get(sub) or isOpen(st.cells.get(sub))),
    }
  }

  // ---- native push thread ----

  // `push_delivery::deliver` for a described frame: admit into the cell (a
  // Closed cell closes the handle), queue, and on a failed queue take the
  // handle back out before closing it (TAKE_BEFORE_CLOSE).
  // `callOk`: `tsfn.call(NonBlocking)` can fail even on a live TSFN (closing
  // env, queue refused), not only after abort.
  pure def pushFrame(st: State, callOk: bool): State = {
    val h = st.nextHandle
    val sub = st.sink
    val st1 = { ...st, nextHandle: h + 1, pushedAfterStop: st.pushedAfterStop or stopReturned(st) }
    match st1.cells.get(sub) {
      | Closed => closeHandle(st1, h)
      | Open(hs) =>
        if (st1.tsfnAlive.get(sub) and callOk) { ...st1, cells: st1.cells.set(sub, Open(hs.union(Set(h)))) }
        else if (TAKE_BEFORE_CLOSE) closeHandle(st1, h)
        else closeHandle({ ...st1, cells: st1.cells.set(sub, Open(hs.union(Set(h)))) }, h)
    }
  }

  pure def queuedIn(c: Cell, h: int): bool = match c {
    | Open(hs) => hs.contains(h)
    | Closed => false
  }

  pure def without(c: Cell, h: int): Cell = match c {
    | Open(hs) => Open(hs.exclude(Set(h)))
    | Closed => Closed
  }

  // ---- actions ----

  action init = s' = {
    phase: Polling,
    effects: [],
    sink: NONE,
    nativeAlive: true,
    tsfnAlive: SUBS.mapBy(_ => false),
    cells: SUBS.mapBy(_ => Closed),
    nextSub: 0,
    nextHandle: 0,
    closedCount: HANDLES.mapBy(_ => 0),
    consumed: Set(),
    pushedAfterStop: false,
    destroyedBeforeTeardown: false,
  }

  action subscribe = all {
    quiet(s),
    s.nextSub < MAX_SUBS,
    match s.phase {
      | Polling => true
      | Pushing(_) => true
      | Stopped => false
    },
    s' = { ...s, phase: Polling, effects: subscribeEffects(s.phase) },
  }

  action unsubscribe = all {
    quiet(s),
    match s.phase {
      | Polling => false
      | Pushing(_) => true
      | Stopped => false
    },
    s' = { ...s, phase: Polling, effects: unsubscribeEffects(s.phase) },
  }

  // stop() and Drop share this path; stop on a stopped receiver is a no-op.
  action stop = all {
    quiet(s),
    s' = { ...s, phase: Stopped, effects: stopEffects(s.phase) },
  }

  action advance = {
    nondet createOk = Set(true, false).oneOf()
    all {
      s.effects.length() > 0,
      s' = runEffect({ ...s, effects: s.effects.tail() }, s.effects.head(), createOk),
    }
  }

  action push = {
    nondet callOk = Set(true, false).oneOf()
    all {
      s.sink != NONE,
      s.nextHandle < MAX_HANDLES,
      s' = pushFrame(s, callOk),
    }
  }

  action consume = {
    nondet sub = SUBS.oneOf()
    nondet h = HANDLES.oneOf()
    all {
      quiet(s),
      s.tsfnAlive.get(sub),
      queuedIn(s.cells.get(sub), h),
      s' = { ...s, cells: s.cells.set(sub, without(s.cells.get(sub), h)), consumed: s.consumed.union(Set(h)) },
    }
  }

  action step = any { subscribe, unsubscribe, stop, advance, push, consume }

  // ---- invariants ----

  // No handle is closed twice or both handed to JS and closed; once stop()
  // has returned, every pushed handle is either JS's or closed.
  val everyHandleClosedOnce = and {
    HANDLES.forall(h => s.closedCount.get(h) <= 1),
    s.consumed.forall(h => s.closedCount.get(h) == 0),
    stopReturned(s) implies HANDLES.forall(h =>
      h >= s.nextHandle or s.consumed.contains(h) or s.closedCount.get(h) == 1
    ),
  }

  // After stop() returns the sink is cleared and no frame is pushed.
  val noSinkAfterStop = and {
    not(s.pushedAfterStop),
    stopReturned(s) implies s.sink == NONE,
  }

  // A live TSFN always has a live native receiver behind it.
  val noSubscriptionWithoutReceiver = SUBS.forall(sub => s.tsfnAlive.get(sub) implies s.nativeAlive)

  // The native receiver is destroyed only after every subscription is retired.
  val destroyAfterTeardown = not(s.destroyedBeforeTeardown)
}

module correct {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = false, CLOSED_CELL = true, TAKE_BEFORE_CLOSE = true, STOP_DESTROYS = true, DESTROY_FIRST = false).*
}

// Single flips of bugDrainBeforeAbortNoClosedCell: each alone keeps
// everyHandleClosedOnce (see the header).
module drainBeforeAbortOnly {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = true, CLOSED_CELL = true, TAKE_BEFORE_CLOSE = true, STOP_DESTROYS = true, DESTROY_FIRST = false).*
}

module noClosedCellOnly {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = false, CLOSED_CELL = false, TAKE_BEFORE_CLOSE = true, STOP_DESTROYS = true, DESTROY_FIRST = false).*
}

module bugDrainBeforeAbortNoClosedCell {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = true, CLOSED_CELL = false, TAKE_BEFORE_CLOSE = true, STOP_DESTROYS = true, DESTROY_FIRST = false).*
}

module bugCloseWithoutTake {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = false, CLOSED_CELL = true, TAKE_BEFORE_CLOSE = false, STOP_DESTROYS = true, DESTROY_FIRST = false).*
}

module bugStopLeavesSink {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = false, CLOSED_CELL = true, TAKE_BEFORE_CLOSE = true, STOP_DESTROYS = false, DESTROY_FIRST = false).*
}

module bugDestroyFirst {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = false, CLOSED_CELL = true, TAKE_BEFORE_CLOSE = true, STOP_DESTROYS = true, DESTROY_FIRST = true).*
}
