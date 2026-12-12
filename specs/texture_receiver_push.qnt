// Model of `TextureReceiver`'s push lifecycle in packages/native/src/lib.rs
// (with the pure reducer in packages/native/src/receiver_phase.rs and the
// push sink's per-frame decisions in packages/native/src/push_delivery.rs and
// the rejection gate in packages/native/src/push_rejection.rs):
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
// Push events and the rejection gate (#220, #228, #265). The native side
// calls the sink with `PushEvent::Frame` (a described frame, `push`), a frame
// it could not describe to Electron (`push_delivery::deliver(Err(handle))`,
// `pushUndescribed`: the handle is closed and the drop is reported as
// UNSUPPORTED_PIXEL_FORMAT) or `PushEvent::Rejected(reason)`
// (`pushRejected`). Each native call gets the next sequence number `seq`:
// the calls are serialized (mac: every sink call runs under `push.mutex`,
// staging-thread rejections and Metal completions alike, and completions of
// one command queue run in commit order; win: the one Spout push worker), so
// `seq` is the order of the native sink calls. That is not always the order
// frames were staged: on mac a frame staged before a rejection reaches the
// sink when its command buffer completes, which can be after the rejection.
// Frames and rejections share the subscription's one TSFN (`PushDelivery::Frame | Rejected`), a FIFO the JS thread drains in
// order (`consume`): `fifo` per subscription, and `seen` is what JS was
// handed, in order. The `RejectionGate` belongs to the sink (`frame_sink`
// builds one per installed subscription): `gates` is its `last`, 0 while
// frames are delivered (Delivering), else the last reported reason
// (Rejected(reason)). `should_report` swaps the reason in and reports when it
// differs; `delivered()` runs for every described frame before it is
// admitted. A failed `tsfn.call` means the TSFN is closing, and a closing
// napi TSFN never accepts a call again (`closing`).
//
//   invariant                      | correct | bug module
//   -------------------------------+---------+-----------------------------------
//   everyHandleClosedOnce (leak)   | holds   | bugDrainBeforeAbortNoClosedCell
//   everyHandleClosedOnce (double) | holds   | bugCloseWithoutTake
//   noSinkAfterStop                | holds   | bugStopLeavesSink
//   noSubscriptionWithoutReceiver  | holds   | bugDestroyFirst (design rule, see DESTROY_FIRST)
//   destroyAfterTeardown           | holds   | bugDestroyFirst (design rule, see DESTROY_FIRST)
//   noStaleRejection               | holds   | bugRejectionQueue
//   reportedOncePerState           | holds   | bugNoGate
//   noRejectionSwallowed           | holds   | bugNoRearm
//   neverReportedAfterFrame (witness) | fails | — (R(A), frame, R(A): the gate re-arms)
//
// The leak needs both flips of bugDrainBeforeAbortNoClosedCell. Each alone
// keeps everyHandleClosedOnce (modules drainBeforeAbortOnly / noClosedCellOnly
// hold): with drain-first alone a late push finds the cell Closed and closes
// its own handle; with an Open-but-empty cell alone the ClearCallback barrier
// already ran, so no push can land after the drain. The Closed cell is
// defence in depth behind the native barrier.
//
// Holds (expect "[ok] No violation found"):
//   for inv in everyHandleClosedOnce noSinkAfterStop noSubscriptionWithoutReceiver destroyAfterTeardown \
//       noStaleRejection reportedOncePerState noRejectionSwallowed; do
//     pnpm exec quint run specs/texture_receiver_push.qnt --main=correct \
//       --invariant=$inv --max-steps=12 --max-samples=200000 --seed=1; done
//   for m in drainBeforeAbortOnly noClosedCellOnly; do
//     pnpm exec quint run specs/texture_receiver_push.qnt --main=$m \
//       --invariant=everyHandleClosedOnce --max-steps=12 --max-samples=200000 --seed=1; done
//
// Violated (expect "[violation] Found an issue"):
//   pnpm exec quint run specs/texture_receiver_push.qnt --main=bugDrainBeforeAbortNoClosedCell --invariant=everyHandleClosedOnce --max-steps=12 --max-samples=200000 --seed=1
//   pnpm exec quint run specs/texture_receiver_push.qnt --main=bugCloseWithoutTake --invariant=everyHandleClosedOnce --max-steps=12 --max-samples=200000 --seed=1
//   pnpm exec quint run specs/texture_receiver_push.qnt --main=bugStopLeavesSink --invariant=noSinkAfterStop --max-steps=12 --max-samples=200000 --seed=1
//   pnpm exec quint run specs/texture_receiver_push.qnt --main=bugDestroyFirst --invariant=noSubscriptionWithoutReceiver --max-steps=12 --max-samples=200000 --seed=1
//   pnpm exec quint run specs/texture_receiver_push.qnt --main=bugDestroyFirst --invariant=destroyAfterTeardown --max-steps=12 --max-samples=200000 --seed=1
//   pnpm exec quint run specs/texture_receiver_push.qnt --main=bugRejectionQueue --invariant=noStaleRejection --max-steps=12 --max-samples=200000 --seed=1
//   pnpm exec quint run specs/texture_receiver_push.qnt --main=bugNoGate --invariant=reportedOncePerState --max-steps=12 --max-samples=200000 --seed=1
//   pnpm exec quint run specs/texture_receiver_push.qnt --main=bugNoRearm --invariant=noRejectionSwallowed --max-steps=12 --max-samples=200000 --seed=1
//   pnpm exec quint run specs/texture_receiver_push.qnt --main=correct --invariant=neverReportedAfterFrame --max-steps=12 --max-samples=200000 --seed=1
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
  // Rejections are reported through the same TSFN as frames, so JS sees both
  // in native order. False: a second queue for rejections that JS drains
  // independently. Correct: true.
  const ONE_QUEUE: bool
  // The sink reports a rejection only when `RejectionGate::should_report`
  // says so. False: every rejected frame is reported. Correct: true.
  const GATE: bool
  // A described frame calls `RejectionGate::delivered()`. False: the gate is
  // never re-armed, so a reason seen once is never reported again. Correct:
  // true.
  const REARM_ON_DELIVER: bool

  pure val NONE = -1
  pure val MAX_SUBS = 2
  pure val MAX_HANDLES = 4
  pure val SUBS = 0.to(MAX_SUBS - 1)
  pure val HANDLES = 0.to(MAX_HANDLES - 1)
  pure val MAX_SEQ = 6
  // `PushRejection` discriminants (0 = Delivering in the gate).
  pure val DELIVERING = 0
  pure val UNSUPPORTED_PIXEL_FORMAT = 1
  pure val COPY_FAILED = 3
  pure val REASONS = Set(UNSUPPORTED_PIXEL_FORMAT, COPY_FAILED)

  type ReceiverPhase = Polling | Pushing(int) | Stopped
  type Cell = Open(Set[int]) | Closed
  type Effect = Create | Install(int) | ClearCallback(int) | AbortTsfn(int) | CloseCell(int) | DestroyNative
  // What one TSFN call carries (`PushDelivery`), with the native `seq`.
  type Delivery = DFrame({ handle: int, seq: int }) | DRejected({ reason: int, seq: int })
  // The last delivery a subscription's TSFN accepted (ghost).
  type Queued = QNothing | QFrame | QRejected(int)

  type State = {
    phase: ReceiverPhase,
    effects: List[Effect], // the current public call's steps not yet run
    sink: int, // subscription the native callback feeds (NONE = cleared)
    nativeAlive: bool,
    tsfnAlive: int -> bool,
    cells: int -> Cell,
    nextSub: int,
    nextHandle: int,
    nextSeq: int,
    gates: int -> int, // RejectionGate.last of each subscription's sink
    closing: int -> bool, // a tsfn.call failed: the TSFN takes no more calls
    fifo: int -> List[Delivery], // the subscription's TSFN queue
    rejectionQueue: int -> List[Delivery], // !ONE_QUEUE only
    // ghosts
    seen: int -> List[Delivery], // what JS was handed, in order
    lastQueued: int -> Queued,
    swallowed: bool,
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
  // A described frame first re-arms the gate (`gate.delivered()`), then is
  // admitted and queued; a queued frame goes to the back of the FIFO.
  pure def pushFrame(st: State, callOk: bool): State = {
    val h = st.nextHandle
    val sub = st.sink
    val seq = st.nextSeq
    val st1 = {
      ...st,
      nextHandle: h + 1,
      nextSeq: seq + 1,
      pushedAfterStop: st.pushedAfterStop or stopReturned(st),
      gates: if (REARM_ON_DELIVER) st.gates.set(sub, DELIVERING) else st.gates,
    }
    match st1.cells.get(sub) {
      | Closed => closeHandle(st1, h)
      | Open(hs) =>
        if (callAccepted(st1, sub, callOk)) {
          ...st1,
          cells: st1.cells.set(sub, Open(hs.union(Set(h)))),
          fifo: st1.fifo.setBy(sub, q => q.append(DFrame({ handle: h, seq: seq }))),
          lastQueued: st1.lastQueued.set(sub, QFrame),
        }
        else {
          val st2 = markClosing(st1, sub, callOk)
          if (TAKE_BEFORE_CLOSE) closeHandle(st2, h)
          else closeHandle({ ...st2, cells: st2.cells.set(sub, Open(hs.union(Set(h)))) }, h)
        }
    }
  }

  // `tsfn.call(NonBlocking)` succeeds on a live TSFN that is not closing.
  // `callOk = false` is the call that finds it closing (env teardown).
  pure def callAccepted(st: State, sub: int, callOk: bool): bool =
    st.tsfnAlive.get(sub) and callOk and not(st.closing.get(sub))

  pure def markClosing(st: State, sub: int, callOk: bool): State =
    if (callOk) st else { ...st, closing: st.closing.set(sub, true) }

  // `push_delivery::reject`: swap the reason into the gate; report (log and
  // queue to `onError`, best-effort) when it differs. `seq` is the native
  // call's number. A silent rejection is fine only when JS's queue already
  // ends with the same reason (`swallowed` otherwise), unless the TSFN can no
  // longer deliver anything.
  pure def rejectFrame(st: State, sub: int, reason: int, seq: int, callOk: bool): State = {
    val report = if (GATE) st.gates.get(sub) != reason else true
    val st1 = { ...st, gates: st.gates.set(sub, reason) }
    if (not(report)) {
      ...st1,
      swallowed: st1.swallowed or (
        st1.tsfnAlive.get(sub) and not(st1.closing.get(sub)) and st1.lastQueued.get(sub) != QRejected(reason)
      ),
    }
    else if (callAccepted(st1, sub, callOk)) {
      val d = DRejected({ reason: reason, seq: seq })
      if (ONE_QUEUE) {
        ...st1,
        fifo: st1.fifo.setBy(sub, q => q.append(d)),
        lastQueued: st1.lastQueued.set(sub, QRejected(reason)),
      }
      else {
        ...st1,
        rejectionQueue: st1.rejectionQueue.setBy(sub, q => q.append(d)),
        lastQueued: st1.lastQueued.set(sub, QRejected(reason)),
      }
    }
    else markClosing(st1, sub, callOk)
  }

  // `PushEvent::Rejected(reason)` from the native push path.
  pure def pushRejection(st: State, reason: int, callOk: bool): State = {
    val seq = st.nextSeq
    val st1 = { ...st, nextSeq: seq + 1, pushedAfterStop: st.pushedAfterStop or stopReturned(st) }
    rejectFrame(st1, st1.sink, reason, seq, callOk)
  }

  // A staged frame Electron cannot describe: `deliver(Err(handle))` closes
  // the handle and reports UNSUPPORTED_PIXEL_FORMAT, without re-arming.
  pure def pushUndescribedFrame(st: State, callOk: bool): State = {
    val h = st.nextHandle
    val seq = st.nextSeq
    val st1 = closeHandle(
      { ...st, nextHandle: h + 1, nextSeq: seq + 1, pushedAfterStop: st.pushedAfterStop or stopReturned(st) },
      h,
    )
    rejectFrame(st1, st1.sink, UNSUPPORTED_PIXEL_FORMAT, seq, callOk)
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
    nextSeq: 0,
    gates: SUBS.mapBy(_ => DELIVERING),
    closing: SUBS.mapBy(_ => false),
    fifo: SUBS.mapBy(_ => []),
    rejectionQueue: SUBS.mapBy(_ => []),
    seen: SUBS.mapBy(_ => []),
    lastQueued: SUBS.mapBy(_ => QNothing),
    swallowed: false,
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
      s.nextSeq < MAX_SEQ,
      s' = pushFrame(s, callOk),
    }
  }

  action pushRejected = {
    nondet callOk = Set(true, false).oneOf()
    nondet reason = REASONS.oneOf()
    all {
      s.sink != NONE,
      s.nextSeq < MAX_SEQ,
      s' = pushRejection(s, reason, callOk),
    }
  }

  action pushUndescribed = {
    nondet callOk = Set(true, false).oneOf()
    all {
      s.sink != NONE,
      s.nextHandle < MAX_HANDLES,
      s.nextSeq < MAX_SEQ,
      s' = pushUndescribedFrame(s, callOk),
    }
  }

  // The JS thread runs the TSFN's queue in order. A frame's handle becomes
  // JS's (`take_pending` in the TSFN callback); a frame whose handle is no
  // longer in the cell is not consumed (only reachable on bug modules).
  pure def handOut(st: State, sub: int, d: Delivery): State = match d {
    | DFrame(f) =>
      if (queuedIn(st.cells.get(sub), f.handle)) {
        ...st,
        cells: st.cells.set(sub, without(st.cells.get(sub), f.handle)),
        consumed: st.consumed.union(Set(f.handle)),
        seen: st.seen.setBy(sub, l => l.append(d)),
      }
      else st
    | DRejected(_) => { ...st, seen: st.seen.setBy(sub, l => l.append(d)) }
  }

  action consume = {
    nondet sub = SUBS.oneOf()
    all {
      quiet(s),
      s.tsfnAlive.get(sub),
      s.fifo.get(sub).length() > 0,
      s' = handOut({ ...s, fifo: s.fifo.setBy(sub, q => q.tail()) }, sub, s.fifo.get(sub).head()),
    }
  }

  // !ONE_QUEUE: JS drains the rejection queue on its own.
  action consumeRejection = {
    nondet sub = SUBS.oneOf()
    all {
      quiet(s),
      s.tsfnAlive.get(sub),
      s.rejectionQueue.get(sub).length() > 0,
      s' = handOut(
        { ...s, rejectionQueue: s.rejectionQueue.setBy(sub, q => q.tail()) },
        sub,
        s.rejectionQueue.get(sub).head(),
      ),
    }
  }

  action step = any { subscribe, unsubscribe, stop, advance, push, pushRejected, pushUndescribed, consume, consumeRejection }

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

  pure def seqOf(d: Delivery): int = match d {
    | DFrame(f) => f.seq
    | DRejected(r) => r.seq
  }

  pure def isFrame(d: Delivery): bool = match d {
    | DFrame(_) => true
    | DRejected(_) => false
  }

  pure def reasonOf(d: Delivery): int = match d {
    | DFrame(_) => DELIVERING
    | DRejected(r) => r.reason
  }

  // Once JS has a recovered frame, it is never handed a rejection of a frame
  // the native side dropped before that one.
  val noStaleRejection = SUBS.forall(sub => {
    val l = s.seen.get(sub)
    l.indices().forall(i => l.indices().forall(j =>
      (i < j and isFrame(l[i]) and not(isFrame(l[j]))) implies seqOf(l[j]) > seqOf(l[i])
    ))
  })

  // JS is told each reason once per state change: a report never repeats the
  // reason JS was handed just before it. A frame in between re-arms it, and a
  // change of reason is a new state (A, B, A reports all three).
  val reportedOncePerState = SUBS.forall(sub => {
    val l = s.seen.get(sub)
    l.indices().forall(j =>
      (j > 0 and not(isFrame(l[j - 1])) and not(isFrame(l[j]))) implies reasonOf(l[j - 1]) != reasonOf(l[j])
    )
  })

  // A rejection the gate keeps silent is one JS's queue already ends with:
  // the first rejection, a change of reason and the first one after frames
  // flowed again are all reported.
  val noRejectionSwallowed = not(s.swallowed)

  // Witness (fails on correct): the gate re-arms. Some subscription hands JS
  // a rejection, then a frame, then the same reason again.
  val neverReportedAfterFrame = SUBS.forall(sub => {
    val l = s.seen.get(sub)
    l.indices().forall(i => l.indices().forall(k => l.indices().forall(j =>
      not(i < k and k < j and not(isFrame(l[i])) and isFrame(l[k]) and not(isFrame(l[j]))
        and reasonOf(l[i]) == reasonOf(l[j]))
    )))
  })
}

module correct {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = false, CLOSED_CELL = true, TAKE_BEFORE_CLOSE = true, STOP_DESTROYS = true, DESTROY_FIRST = false, ONE_QUEUE = true, GATE = true, REARM_ON_DELIVER = true).*
}

// Single flips of bugDrainBeforeAbortNoClosedCell: each alone keeps
// everyHandleClosedOnce (see the header).
module drainBeforeAbortOnly {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = true, CLOSED_CELL = true, TAKE_BEFORE_CLOSE = true, STOP_DESTROYS = true, DESTROY_FIRST = false, ONE_QUEUE = true, GATE = true, REARM_ON_DELIVER = true).*
}

module noClosedCellOnly {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = false, CLOSED_CELL = false, TAKE_BEFORE_CLOSE = true, STOP_DESTROYS = true, DESTROY_FIRST = false, ONE_QUEUE = true, GATE = true, REARM_ON_DELIVER = true).*
}

module bugDrainBeforeAbortNoClosedCell {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = true, CLOSED_CELL = false, TAKE_BEFORE_CLOSE = true, STOP_DESTROYS = true, DESTROY_FIRST = false, ONE_QUEUE = true, GATE = true, REARM_ON_DELIVER = true).*
}

module bugCloseWithoutTake {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = false, CLOSED_CELL = true, TAKE_BEFORE_CLOSE = false, STOP_DESTROYS = true, DESTROY_FIRST = false, ONE_QUEUE = true, GATE = true, REARM_ON_DELIVER = true).*
}

module bugStopLeavesSink {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = false, CLOSED_CELL = true, TAKE_BEFORE_CLOSE = true, STOP_DESTROYS = false, DESTROY_FIRST = false, ONE_QUEUE = true, GATE = true, REARM_ON_DELIVER = true).*
}

module bugDestroyFirst {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = false, CLOSED_CELL = true, TAKE_BEFORE_CLOSE = true, STOP_DESTROYS = true, DESTROY_FIRST = true, ONE_QUEUE = true, GATE = true, REARM_ON_DELIVER = true).*
}

// Rejections on their own queue: JS can be handed a rejection of an older
// frame after a newer frame (the reason #228 shares one TSFN).
module bugRejectionQueue {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = false, CLOSED_CELL = true, TAKE_BEFORE_CLOSE = true, STOP_DESTROYS = true, DESTROY_FIRST = false, ONE_QUEUE = false, GATE = true, REARM_ON_DELIVER = true).*
}

// Every rejected frame is reported (the pre-#228 per-frame log).
module bugNoGate {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = false, CLOSED_CELL = true, TAKE_BEFORE_CLOSE = true, STOP_DESTROYS = true, DESTROY_FIRST = false, ONE_QUEUE = true, GATE = false, REARM_ON_DELIVER = true).*
}

// The gate is never re-armed by a delivered frame.
module bugNoRearm {
  import texture_receiver_push(DRAIN_BEFORE_ABORT = false, CLOSED_CELL = true, TAKE_BEFORE_CLOSE = true, STOP_DESTROYS = true, DESTROY_FIRST = false, ONE_QUEUE = true, GATE = true, REARM_ON_DELIVER = false).*
}
