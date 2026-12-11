// Model of packages/renderer/src/shared-texture-receiver.ts
// (SharedTextureReceiverBridgeImpl): the frame-delivery core (push fan-out,
// held frame, per-slot in-flight / pending, SharedImport refs) plus the
// receive sources and the circuit breaker:
//
//   - start(): "push" mode subscribes (_startPush); a failed subscription
//     emits "error" and falls back to polling. "poll" mode starts the timer.
//   - _tick (poll timer): drop-latest when every live target is busy, then
//     one native receive: a frame, nothing, or a receive error.
//   - _onPushedFrame / _onPushRejected (push callbacks, #220).
//   - _recordTickError / _countTickError: receive, import and primary-send
//     failures count toward the breaker; a delivered send resets it; at the
//     threshold the receiver stop()s itself and announces ReceiverStoppedError
//     (#168, #172). Forward send failures and "skipped" sends never count.
//
// Frames are numbered 1, 2, 3, ... in arrival order. One "import" exists per
// frame that reached _fanOut; its refcount mirrors SharedImport.refs. A
// native handle is "held" while the receiver keeps the raw frame (the
// bridge-level `_pending`) and released by releaseNativeHandle.
//
// Two delivery slots: the primary target "P" and one forwardFrames target
// "F". Sends complete asynchronously (`complete(slot)`).
//
// The code keeps its lifecycle in separate fields (`_started`, `_timer`,
// `_subscribed`, `_pending`, `_consecutiveErrors`). `phaseOf` maps them onto
// the phases the R7b refactor (#255) will use —
// Idle | Polling | Pushing{held?} | Tripped | Disposed — and
// `fieldsFormOnePhase` checks that no reachable combination falls outside
// them. MAX_ERRORS is 3 here (MAX_CONSECUTIVE_TICK_ERRORS is 10 in the code):
// the count only sets how long a run takes, not which orders are possible.
//
//   invariant                     | correct | bug module
//   ------------------------------+---------+--------------------------------------------------
//   framesInOrder                 | holds   | —  (existing, #115)
//   noSendAfterDispose            | holds   | —  (existing)
//   noLeakAfterDispose            | holds   | —  (existing)
//   noLeakWhenStopped             | holds   | —  (existing)
//   removedSlotHasNoPending       | holds   | —  (existing)
//   noStrandedQueue               | holds   | —  (existing, #165)
//   fieldsFormOnePhase            | holds   | bugStopKeepsTimer, bugNoFallback, bugTickIgnoresBusy
//   noReceiveWhileStopped         | holds   | bugStopKeepsTimer
//   breakerStopsAtThreshold       | holds   | bugNoBreaker
//   errorsCountConsecutiveFailures| holds   | bugNoResetOnDelivery, bugUncountedRejection
//   tripAnnounced                 | holds   | bugSilentTrip
//   noTripWhileStopped            | FAILS on purpose until #287 (a late failed
//                                 | primary send on a stopped receiver is counted
//                                 | and re-trips the breaker)
//
// Holds (expect "[ok] No violation found"):
//   for inv in framesInOrder noSendAfterDispose noLeakAfterDispose noLeakWhenStopped removedSlotHasNoPending \
//     noStrandedQueue fieldsFormOnePhase noReceiveWhileStopped breakerStopsAtThreshold \
//     errorsCountConsecutiveFailures tripAnnounced; do
//     pnpm exec quint run specs/shared_texture_receiver.qnt --main=correct \
//       --invariant=$inv --max-steps=12 --max-samples=30000 --seed=1; done
//
// Violated (expect "[violation] Found an issue"):
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugStopKeepsTimer --invariant=fieldsFormOnePhase --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugStopKeepsTimer --invariant=noReceiveWhileStopped --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugNoFallback --invariant=fieldsFormOnePhase --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugTickIgnoresBusy --invariant=fieldsFormOnePhase --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugNoBreaker --invariant=breakerStopsAtThreshold --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugNoResetOnDelivery --invariant=errorsCountConsecutiveFailures --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugUncountedRejection --invariant=errorsCountConsecutiveFailures --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugSilentTrip --invariant=tripAnnounced --max-steps=12 --max-samples=30000 --seed=1
//
// Violated on `correct` while #287 is open (the spec models the current code;
// when #287 is fixed, change recordTickError / complete so it holds):
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=correct --invariant=noTripWhileStopped --max-steps=12 --max-samples=30000 --seed=1
module shared_texture_receiver {
  // _countTickError stops the receiver at the threshold. Correct: true.
  const BREAKER: bool
  // A breaker trip emits ReceiverStoppedError. Correct: true.
  const ANNOUNCE_STOP: bool
  // _recordDelivered resets the consecutive-error counter. Correct: true.
  const RESET_ON_DELIVERY: bool
  // _onPushRejected counts toward the breaker. Correct: true.
  const COUNT_REJECTIONS: bool
  // _startPush starts polling when the subscription fails. Correct: true.
  const FALLBACK_TO_POLL: bool
  // stop() clears the poll interval (_stopPolling). Correct: true.
  const STOP_CLEARS_TIMER: bool
  // _tick skips the receive when every live target is busy. Correct: true.
  const TICK_SKIPS_WHEN_BUSY: bool

  pure val SLOTS = Set("P", "F")
  pure val NONE = 0
  pure val MAX_FRAMES = 6
  pure val MAX_ERRORS = 3
  pure val MODES = Set("push", "poll")

  type State = {
    mode: str, // constructor option, fixed for the bridge's lifetime
    started: bool, // _started
    disposed: bool, // _disposed
    timer: bool, // _timer !== null
    subscribed: bool, // _subscribed
    errors: int, // _consecutiveErrors
    present: Set[str], // this.slots
    inFlight: str -> int, // frame being sent per slot (NONE = idle)
    pending: str -> int, // slot.pending (NONE = none)
    held: int, // bridge _pending raw frame (NONE = none)
    refs: int -> int, // SharedImport refs per frame
    lastSent: str -> int, // highest frame handed to sendSharedTexture per slot
    nextFrame: int,
    // ---- ghost ----
    orderViolated: bool,
    sentAfterDispose: bool,
    streak: int, // counted failures since start() or the last delivered send
    tripped: bool, // the last stop came from the breaker
    trips: int,
    announced: int, // ReceiverStoppedError emits
    receivedWhileStopped: bool, // a native receive ran while not started
    trippedWhileStopped: bool, // the breaker tripped on a receiver that was not started
  }

  var s: State

  // ---- phases (the names R7b will use) ----

  type Phase = Idle | Polling | Pushing | Tripped | Disposed | Inconsistent

  pure def phaseOf(st: State): Phase =
    if (st.disposed)
      if (st.started or st.timer or st.subscribed or st.held != NONE) Inconsistent else Disposed
    else if (not(st.started))
      if (st.timer or st.subscribed or st.held != NONE) Inconsistent
      else if (st.tripped) Tripped
      else Idle
    else if (st.timer and not(st.subscribed) and st.held == NONE) Polling
    else if (st.subscribed and not(st.timer)) Pushing
    else Inconsistent

  // ---- refcount helpers ----
  pure def retain(st: State, f: int): State =
    { ...st, refs: st.refs.setBy(f, r => r + 1) }

  pure def release(st: State, f: int): State =
    if (f == NONE) st
    else { ...st, refs: st.refs.setBy(f, r => if (r == 0) 0 else r - 1) }

  // dropSlotPending
  pure def dropPending(st: State, slot: str): State = {
    val p = st.pending.get(slot)
    if (p == NONE) st
    else release({ ...st, pending: st.pending.set(slot, NONE) }, p)
  }

  // stop(): clear the poll interval, unsubscribe push, drop the held raw
  // frame and every present slot's pending import.
  pure def doStop(st: State): State = {
    val cleared = {
      ...st,
      started: false,
      timer: if (STOP_CLEARS_TIMER) false else st.timer,
      subscribed: false,
      held: NONE,
    }
    cleared.present.fold(cleared, (acc, sl) => dropPending(acc, sl))
  }

  // _recordTickError → _countTickError: count, and at the threshold stop and
  // announce ReceiverStoppedError. The announcement happens even when the
  // triggering "error" emit throws (#172), so it is not conditional here.
  pure def recordTickError(st: State): State = {
    val counted = { ...st, errors: st.errors + 1, streak: st.streak + 1 }
    if (BREAKER and counted.errors >= MAX_ERRORS)
      {
        ...doStop(counted),
        tripped: true,
        trippedWhileStopped: counted.trippedWhileStopped or not(counted.started),
        trips: counted.trips + 1,
        announced: counted.announced + (if (ANNOUNCE_STOP) 1 else 0),
      }
    else counted
  }

  // _deliverTo(slot, shared) — the synchronous part: mark in flight and
  // hand the frame to sendSharedTexture.
  pure def startSend(st: State, slot: str, f: int): State = {
    val violated = st.orderViolated or f <= st.lastSent.get(slot)
    {
      ...st,
      inFlight: st.inFlight.set(slot, f),
      lastSent: st.lastSent.set(slot, f),
      orderViolated: violated,
      sentAfterDispose: st.sentAfterDispose or st.disposed,
    }
  }

  pure def with_pending(st: State, slot: str, f: int): State =
    { ...st, pending: st.pending.set(slot, f) }

  // one iteration of _fanOut's loop
  pure def fanOutOne(st: State, slot: str, f: int): State =
    if (st.inFlight.get(slot) != NONE)
      retain(dropPending(st, slot), f).with_pending(slot, f)
    else
      startSend(retain(dropPending(st, slot), f), slot, f)

  // _dispatchFrame(frame) (all present slots are live targets).
  // this._dropPending() runs first on every path, so an older held frame
  // is never delivered after `f` (#115). `importOk` is _prepare's outcome
  // (pixel-format check + importSharedTexture); a failure is a frame-level
  // error that counts toward the breaker (_recordFrameError).
  pure def dispatch(st: State, f: int, importOk: bool): State = {
    val cleared = { ...st, held: NONE }
    val live = cleared.present
    if (live.size() == 0) cleared // releaseNativeHandle
    else if (live.forall(sl => cleared.inFlight.get(sl) != NONE))
      // this._pending = frame
      { ...cleared, held: f }
    else if (not(importOk)) recordTickError(cleared)
    else {
      // _prepare imported the frame: new SharedImport (refs = 1)
      val imported = { ...cleared, refs: cleared.refs.put(f, 1) }
      val fanned = live.fold(imported, (acc, sl) => fanOutOne(acc, sl, f))
      release(fanned, f) // shared.release()
    }
  }

  // _deliverNext(slot)
  pure def deliverNext(st: State, slot: str, importOk: bool): State =
    if (st.disposed or not(st.started)) st
    else if (st.held != NONE) {
      val h = st.held
      dispatch(dropPending({ ...st, held: NONE }, slot), h, importOk)
    } else {
      val queued = st.pending.get(slot)
      if (queued == NONE or not(st.present.contains(slot))) st
      else startSend({ ...st, pending: st.pending.set(slot, NONE) }, slot, queued)
    }

  // ---- actions ----

  action init = {
    nondet mode = MODES.oneOf()
    s' = {
      mode: mode,
      started: false,
      disposed: false,
      timer: false,
      subscribed: false,
      errors: 0,
      present: Set("P"),
      inFlight: SLOTS.mapBy(_ => NONE),
      pending: SLOTS.mapBy(_ => NONE),
      held: NONE,
      refs: Map(),
      lastSent: SLOTS.mapBy(_ => NONE),
      nextFrame: 1,
      orderViolated: false,
      sentAfterDispose: false,
      streak: 0,
      tripped: false,
      trips: 0,
      announced: 0,
      receivedWhileStopped: false,
      trippedWhileStopped: false,
    }
  }

  // start(): reset the breaker; "push" subscribes (_startPush) and falls
  // back to polling when the subscription fails (the failure is emitted on
  // "error" but does not count toward the breaker); "poll" starts the timer.
  action start = all {
    not(s.disposed),
    not(s.started),
    nondet subscribeOk = Set(true, false).oneOf()
    val st = { ...s, started: true, errors: 0, streak: 0, tripped: false }
    s' =
      if (st.mode == "poll") { ...st, timer: true }
      else if (subscribeOk) { ...st, subscribed: true }
      else if (FALLBACK_TO_POLL) { ...st, timer: true }
      else st,
  }

  // stop() called by the caller
  action stop = s' = { ...doStop(s), tripped: false }

  // dispose()
  action dispose = all {
    not(s.disposed),
    s' = { ...doStop(s), disposed: true, present: Set() },
  }

  // forwardFrames(target)
  action addForward = all {
    not(s.disposed),
    not(s.present.contains("F")),
    s.inFlight.get("F") == NONE, // a fresh slot object starts idle
    s' = { ...s, present: s.present.union(Set("F")) },
  }

  // forward.dispose() / target "destroyed" → _removeSlot
  action removeForward = all {
    s.present.contains("F"),
    s' = dropPending({ ...s, present: s.present.exclude(Set("F")) }, "F"),
  }

  // The native push callbacks only fire for a subscription; a late one may
  // still arrive after stop() / dispose(), which the code ignores.
  val pushCallbackPossible: bool =
    s.mode == "push" and (s.subscribed or not(s.started))

  // native push callback → _onPushedFrame
  action pushFrame = all {
    pushCallbackPossible,
    s.nextFrame <= MAX_FRAMES,
    nondet importOk = Set(true, false).oneOf()
    val f = s.nextFrame
    val st = { ...s, nextFrame: f + 1 }
    s' = if (st.disposed or not(st.started)) st else dispatch(st, f, importOk),
  }

  // native push rejection callback → _onPushRejected (#220)
  action pushRejected = all {
    pushCallbackPossible,
    s' =
      if (s.disposed or not(s.started)) s
      else if (COUNT_REJECTIONS) recordTickError(s)
      else { ...s, streak: s.streak + 1 },
  }

  // poll interval fires → _tick. The interval only exists while `_timer` is
  // set; _tick itself checks only `_disposed`.
  action tick = all {
    s.timer,
    nondet outcome = Set("frame", "none", "fail").oneOf()
    nondet importOk = Set(true, false).oneOf()
    val busyAll = s.present.size() > 0 and s.present.forall(sl => s.inFlight.get(sl) != NONE)
    val st = { ...s, receivedWhileStopped: s.receivedWhileStopped or not(s.started) }
    s' =
      if (s.disposed or (TICK_SKIPS_WHEN_BUSY and busyAll)) s
      else if (outcome == "fail") recordTickError(st)
      else if (outcome == "frame" and s.nextFrame <= MAX_FRAMES)
        dispatch({ ...st, nextFrame: s.nextFrame + 1 }, s.nextFrame, importOk)
      else st,
  }

  // sendSharedTexture for `slot` settles → rest of _deliverTo: release the
  // import, consume the outcome (unless disposed), hand the slot its next
  // frame. "delivered" resets the breaker; a failed primary send counts
  // toward it; a failed forward send and a "skipped" send do neither.
  action complete(slot: str): bool = all {
    s.inFlight.get(slot) != NONE,
    nondet outcome = Set("delivered", "failed", "skipped").oneOf()
    nondet importOk = Set(true, false).oneOf()
    val f = s.inFlight.get(slot)
    val released = release({ ...s, inFlight: s.inFlight.set(slot, NONE) }, f)
    val settled =
      if (released.disposed) released
      else if (outcome == "delivered")
        { ...released, errors: if (RESET_ON_DELIVERY) 0 else released.errors, streak: 0 }
      else if (outcome == "failed" and slot == "P") recordTickError(released)
      else released
    s' = if (settled.disposed) settled else deliverNext(settled, slot, importOk),
  }

  // Same settle, but releasing the import or consuming the outcome throws:
  // a native release failure, an "error" / "fps" listener throws, or "error"
  // is emitted with no listener. Release and settle each run even when the
  // other throws (#175; the outcome bookkeeping is modeled by `complete`),
  // and _deliverNext runs in a `finally`, so the hand-off still happens
  // (#165, #171); the throw only rejects the _deliverTo promise, which this
  // model does not track.
  action completeThrowing(slot: str): bool = all {
    s.inFlight.get(slot) != NONE,
    nondet importOk = Set(true, false).oneOf()
    val f = s.inFlight.get(slot)
    val st = release({ ...s, inFlight: s.inFlight.set(slot, NONE) }, f)
    s' = if (st.disposed) st else deliverNext(st, slot, importOk),
  }

  action step = {
    nondet slot = SLOTS.oneOf()
    any {
      start,
      stop,
      dispose,
      addForward,
      removeForward,
      pushFrame,
      pushRejected,
      tick,
      complete(slot),
      completeThrowing(slot),
    }
  }

  // ---- invariants ----

  // A target never receives an older frame after a newer one.
  val framesInOrder: bool = not(s.orderViolated)

  // Nothing is handed to sendSharedTexture after dispose().
  val noSendAfterDispose: bool = not(s.sentAfterDispose)

  val quiescent: bool = SLOTS.forall(sl => s.inFlight.get(sl) == NONE)

  // Once disposed and every send has settled, every import is released and
  // no raw frame is held.
  val noLeakAfterDispose: bool =
    (s.disposed and quiescent) implies
      (s.held == NONE and s.refs.keys().forall(f => s.refs.get(f) == 0))

  // Stopped and idle: nothing is retained either.
  val noLeakWhenStopped: bool =
    (not(s.started) and quiescent) implies
      (s.held == NONE and s.refs.keys().forall(f => s.refs.get(f) == 0))

  // A removed slot never keeps a pending import alive.
  val removedSlotHasNoPending: bool =
    SLOTS.forall(sl => not(s.present.contains(sl)) implies s.pending.get(sl) == NONE)

  // While the receiver runs, a target that is not sending never sits on a
  // queued frame: whoever leaves it idle hands that frame on (#165).
  val noStrandedQueue: bool =
    (s.started and not(s.disposed)) implies
      SLOTS.forall(sl => s.inFlight.get(sl) == NONE implies s.pending.get(sl) == NONE)

  // The separate lifecycle fields always describe exactly one of the R7b
  // phases: a running receiver has exactly one frame source (the poll timer
  // or the push subscription), a held raw frame exists only while pushing,
  // and a stopped or disposed receiver has no source and holds nothing.
  val fieldsFormOnePhase: bool = phaseOf(s) != Inconsistent

  // No native receive runs on a stopped receiver.
  val noReceiveWhileStopped: bool = not(s.receivedWhileStopped)

  // A running receiver has fewer than the threshold of consecutive failures:
  // reaching it stops the receiver.
  val breakerStopsAtThreshold: bool = s.started implies s.errors < MAX_ERRORS

  // The breaker's counter is exactly the run of counted failures since
  // start() or the last delivered send (push rejections included).
  val errorsCountConsecutiveFailures: bool = s.errors == s.streak

  // Every breaker trip is announced with ReceiverStoppedError.
  val tripAnnounced: bool = s.announced == s.trips

  // The breaker only trips a running receiver: a stopped one never
  // announces ReceiverStoppedError. Fails on purpose until #287.
  val noTripWhileStopped: bool = not(s.trippedWhileStopped)
}

module correct {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = true).*
}

module bugStopKeepsTimer {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = false, TICK_SKIPS_WHEN_BUSY = true).*
}

module bugNoFallback {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = false, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = true).*
}

module bugTickIgnoresBusy {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = false).*
}

module bugNoBreaker {
  import shared_texture_receiver(BREAKER = false, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = true).*
}

module bugNoResetOnDelivery {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = false, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = true).*
}

module bugUncountedRejection {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = false, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = true).*
}

module bugSilentTrip {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = false, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = true).*
}
