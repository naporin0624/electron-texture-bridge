// Model of packages/renderer/src/shared-texture-receiver.ts
// (SharedTextureReceiverBridgeImpl) and its reducers in
// shared-texture-receiver-phase.ts: the frame-delivery core (push fan-out,
// held frame, per-slot Sending{queued?}, SharedImport refs) plus the receive
// sources and the circuit breaker. Actions and helpers carry the names of
// the reducer events and effects they mirror:
//
//   start / stop / dispose       events "start" / "stop" / "dispose"; the
//                                source opens through the "open-source"
//                                effect and its follow-up event ("subscribed",
//                                "subscribe-failed" → "create-timer",
//                                "timer-started"), atomic here
//   framePushed                  event "frame-pushed"
//   pushRejected                 event "push-rejected" (#220)
//   tick                         event "tick" → effect "poll"
//   routeFrame                   effect "route-frame" (+ event "frame-held")
//   countFailure                 event "failed": count, and at the threshold
//                                the edge to Tripped (effect "trip", #168, #172)
//   sendSettled(slot)            the send outcome ("delivered" / "failed")
//                                then event "send-settled" (handOff)
//   stopSource                   the effects of every edge out of a running
//                                phase: clear-timer / unsubscribe /
//                                release-handle(held) / drop-queues
//
// Frames are numbered 1, 2, 3, ... in arrival order. One "import" exists per
// frame that reached the fan-out; its refcount mirrors SharedImport.refs. A
// native handle is "held" while Pushing{held} keeps the raw frame and
// released by releaseNativeHandle.
//
// Two delivery slots: the primary target "P" and one forwardFrames target
// "F". Sends settle asynchronously (`sendSettled(slot)`).
//
// The state stays field-encoded (`started`, `timer`, `subscribed`, `held`,
// `errors`) so the bug modules can still reach combinations no phase
// describes: `timer` is "a poll interval is alive", `subscribed` is "a push
// subscription is alive". `phaseOf` maps them onto the code's phases —
// Idle | Polling | Pushing{held?} | Tripped | Disposed — and
// `fieldsFormOnePhase` checks that no reachable combination falls outside
// them. Tripped carries no counter in the code; here it is "stopped, not
// disposed and `errors >= MAX_ERRORS`". The ghost `tripped` ("the breaker
// tripped since the last start()") checks that split (`trippedPhaseHasTrip`).
// Three Tripped transitions the code keeps on purpose:
//   (i)   stop while Tripped is a no-op row: the phase stays Tripped.
//   (ii)  a primary send in flight at the trip settles "delivered": the
//         `delivered` row out of Tripped goes to Idle with the count at 0
//         (witness `deliveryNeverLeavesTripped`, violated by design).
//   (iii) a late failed primary send in Idle or Tripped is reported but not
//         counted, so a stopped receiver never trips (again): #287,
//         `noTripWhileStopped` (`bugCountWhileStopped` is the code before
//         the fix).
// MAX_ERRORS is 3 here (MAX_CONSECUTIVE_TICK_ERRORS is 10 in the code): the
// count only sets how long a run takes, not which orders are possible.
//
// Each delivery slot keeps `inFlight` / `pending`. `slotPhaseOf` maps them
// onto the slot phases — Idle | Sending{queued?} (SlotIdle | Sending |
// SendingQueued here) — and `slotsFormOnePhase` checks that an idle slot
// never keeps a queued frame, running or not.
//
//   invariant                     | correct | bug module
//   ------------------------------+---------+--------------------------------------------------
//   framesInOrder                 | holds   | —  (existing, #115)
//   noSendAfterDispose            | holds   | —  (existing)
//   noLeakAfterDispose            | holds   | —  (existing)
//   noLeakWhenStopped             | holds   | —  (existing)
//   removedSlotHasNoPending       | holds   | —  (existing)
//   noStrandedQueue               | holds   | bugNoHandOff  (existing, #165)
//   fieldsFormOnePhase            | holds   | bugStopKeepsTimer, bugNoFallback, bugTickIgnoresBusy, bugStaleTick
//   slotsFormOnePhase             | holds   | bugStopKeepsSlotQueue, bugNoHandOff
//   trippedPhaseHasTrip           | holds   | bugNoBreaker
//   noReceiveWhileStopped         | holds   | bugStaleTick (a kept timer alone no longer
//                                 |         | receives: "tick" outside Polling is a no-op row)
//   breakerStopsAtThreshold       | holds   | bugNoBreaker
//   errorsCountConsecutiveFailures| holds   | bugNoResetOnDelivery, bugUncountedRejection
//   tripAnnounced                 | holds   | bugSilentTrip
//   noTripWhileStopped            | holds   | bugCountWhileStopped (#287)
//   deliveryNeverLeavesTripped    | FAILS by design (reachability witness for (ii))
//
// 30000 samples are enough for the fan-out invariants: with the hand-off
// removed, `noStrandedQueue` is found on seeds 1-5 at 30000 samples, the
// same as the fan-out-only spec on main (both already at 1000 samples on
// most seeds).
//
// Holds (expect "[ok] No violation found"):
//   for inv in framesInOrder noSendAfterDispose noLeakAfterDispose noLeakWhenStopped removedSlotHasNoPending \
//     noStrandedQueue fieldsFormOnePhase slotsFormOnePhase trippedPhaseHasTrip noReceiveWhileStopped \
//     breakerStopsAtThreshold errorsCountConsecutiveFailures tripAnnounced noTripWhileStopped; do
//     pnpm exec quint run specs/shared_texture_receiver.qnt --main=correct \
//       --invariant=$inv --max-steps=12 --max-samples=30000 --seed=1; done
//
// Violated (expect "[violation] Found an issue"):
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugStopKeepsTimer --invariant=fieldsFormOnePhase --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugStaleTick --invariant=fieldsFormOnePhase --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugStaleTick --invariant=noReceiveWhileStopped --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugNoFallback --invariant=fieldsFormOnePhase --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugTickIgnoresBusy --invariant=fieldsFormOnePhase --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugStopKeepsSlotQueue --invariant=slotsFormOnePhase --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugNoHandOff --invariant=slotsFormOnePhase --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugNoHandOff --invariant=noStrandedQueue --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugNoBreaker --invariant=breakerStopsAtThreshold --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugNoBreaker --invariant=trippedPhaseHasTrip --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugNoResetOnDelivery --invariant=errorsCountConsecutiveFailures --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugUncountedRejection --invariant=errorsCountConsecutiveFailures --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugSilentTrip --invariant=tripAnnounced --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=bugCountWhileStopped --invariant=noTripWhileStopped --max-steps=12 --max-samples=30000 --seed=1
//
// Violated on `correct` by design (reachability witness, permanent):
//   pnpm exec quint run specs/shared_texture_receiver.qnt --main=correct --invariant=deliveryNeverLeavesTripped --max-steps=12 --max-samples=30000 --seed=1

module shared_texture_receiver {
  // countFailure takes the edge to Tripped at the threshold. Correct: true.
  const BREAKER: bool
  // A breaker trip emits ReceiverStoppedError. Correct: true.
  const ANNOUNCE_STOP: bool
  // The "delivered" event resets the consecutive-error count (resetCount).
  // Correct: true.
  const RESET_ON_DELIVERY: bool
  // The "push-rejected" event counts toward the breaker. Correct: true.
  const COUNT_REJECTIONS: bool
  // "subscribe-failed" creates the fallback timer (create-timer). Correct: true.
  const FALLBACK_TO_POLL: bool
  // stop() clears the poll interval (the clear-timer effect). Correct: true.
  const STOP_CLEARS_TIMER: bool
  // "poll" skips the receive when every live target is busy. Correct: true.
  const TICK_SKIPS_WHEN_BUSY: bool
  // stop() drops every slot's queued frame (the drop-queues effect). Correct: true.
  const STOP_DROPS_SLOT_QUEUES: bool
  // "send-settled" hands the slot its queued frame. Correct: true.
  const HAND_OFF_QUEUED: bool
  // "tick" only polls in Polling (a stale tick elsewhere is a no-op row).
  // Correct: true.
  const TICK_ONLY_WHILE_POLLING: bool
  // A late "failed" primary send is counted only while the receiver runs;
  // in Idle / Tripped it is reported but not counted (#287). Correct: true.
  const COUNT_ONLY_WHILE_RUNNING: bool

  pure val SLOTS = Set("P", "F")
  pure val NONE = 0
  pure val MAX_FRAMES = 6
  pure val MAX_ERRORS = 3
  pure val MODES = Set("push", "poll")

  type State = {
    mode: str, // constructor option, fixed for the bridge's lifetime
    started: bool, // phase is Polling or Pushing
    disposed: bool, // phase Disposed
    timer: bool, // a poll interval is alive (Polling{timer})
    subscribed: bool, // a push subscription is alive (Pushing)
    errors: int, // `errors` of Idle / Polling / Pushing (>= MAX_ERRORS: Tripped)
    present: Set[str], // this.slots
    inFlight: str -> int, // frame being sent per slot (NONE = idle)
    pending: str -> int, // slot.pending (NONE = none)
    held: int, // Pushing{held} raw frame (NONE = none)
    refs: int -> int, // SharedImport refs per frame
    lastSent: str -> int, // highest frame handed to sendSharedTexture per slot
    nextFrame: int,
    // ---- ghost ----
    orderViolated: bool,
    sentAfterDispose: bool,
    streak: int, // counted failures since start() or the last delivered send
    tripped: bool, // the breaker tripped since the last start()
    trips: int,
    announced: int, // ReceiverStoppedError emits
    receivedWhileStopped: bool, // a native receive ran while not started
    trippedWhileStopped: bool, // the breaker tripped on a receiver that was not started
  }

  var s: State

  // ---- phases (ReceiverPhase in shared-texture-receiver-phase.ts) ----

  type Phase = Idle | Polling | Pushing | Tripped | Disposed | Inconsistent

  // Fields only (no ghost). Tripped carries no counter in the code, so a
  // stopped receiver whose `errors` is at the threshold is Tripped, and below
  // it Idle.
  pure def phaseOf(st: State): Phase =
    if (st.disposed)
      if (st.started or st.timer or st.subscribed or st.held != NONE) Inconsistent else Disposed
    else if (not(st.started))
      if (st.timer or st.subscribed or st.held != NONE) Inconsistent
      else if (st.errors >= MAX_ERRORS) Tripped
      else Idle
    else if (st.timer and not(st.subscribed) and st.held == NONE) Polling
    else if (st.subscribed and not(st.timer)) Pushing
    else Inconsistent

  // ---- delivery slot phases (SlotPhase in shared-texture-receiver-phase.ts) ----
  //
  // The code keeps a slot as `Idle | Sending{queued?}`; here it is the two
  // fields `inFlight` and `pending`, so SlotInconsistent stays expressible.

  type SlotPhase = SlotIdle | Sending | SendingQueued | SlotInconsistent

  pure def slotPhaseOf(st: State, sl: str): SlotPhase =
    if (st.inFlight.get(sl) == NONE)
      if (st.pending.get(sl) == NONE) SlotIdle else SlotInconsistent
    else if (st.pending.get(sl) == NONE) Sending
    else SendingQueued

  // ---- refcount helpers ----
  pure def retain(st: State, f: int): State =
    { ...st, refs: st.refs.setBy(f, r => r + 1) }

  pure def release(st: State, f: int): State =
    if (f == NONE) st
    else { ...st, refs: st.refs.setBy(f, r => if (r == 0) 0 else r - 1) }

  // slot event "drop"
  pure def dropPending(st: State, slot: str): State = {
    val p = st.pending.get(slot)
    if (p == NONE) st
    else release({ ...st, pending: st.pending.set(slot, NONE) }, p)
  }

  // The effects of an edge out of a running phase, in order: clear-timer,
  // unsubscribe, release-handle(held), drop-queues.
  pure def stopSource(st: State): State = {
    val cleared = {
      ...st,
      started: false,
      timer: if (STOP_CLEARS_TIMER) false else st.timer,
      subscribed: false,
      held: NONE,
    }
    if (STOP_DROPS_SLOT_QUEUES) cleared.present.fold(cleared, (acc, sl) => dropPending(acc, sl))
    else cleared
  }

  // event "failed": count, and at the threshold take the edge to Tripped
  // (stopSource, then the "trip" effect announces ReceiverStoppedError). The
  // announcement happens even when the triggering "error" emit throws (#172),
  // so it is not conditional here.
  pure def countFailure(st: State): State = {
    val counted = { ...st, errors: st.errors + 1, streak: st.streak + 1 }
    if (BREAKER and counted.errors >= MAX_ERRORS)
      {
        ...stopSource(counted),
        tripped: true,
        trippedWhileStopped: counted.trippedWhileStopped or not(counted.started),
        trips: counted.trips + 1,
        announced: counted.announced + (if (ANNOUNCE_STOP) 1 else 0),
      }
    else counted
  }

  // slot effect "send": the slot is Sending and the frame goes to
  // sendSharedTexture.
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

  // slot event "offer" for one slot of the fan-out: a Sending slot queues
  // `f` (superseding its queued frame), an Idle one sends it.
  pure def fanOutOne(st: State, slot: str, f: int): State =
    if (st.inFlight.get(slot) != NONE)
      retain(dropPending(st, slot), f).with_pending(slot, f)
    else
      startSend(retain(st, f), slot, f)

  // effect "route-frame" (all present slots are live targets). Every edge
  // that routes a frame out of Pushing{held} releases the held frame first,
  // so an older held frame is never delivered after `f` (#115). `importOk`
  // is _prepare's outcome (pixel-format check + importSharedTexture); a
  // failure is a frame-level error that counts toward the breaker.
  pure def routeFrame(st: State, f: int, importOk: bool): State = {
    val cleared = { ...st, held: NONE }
    val live = cleared.present
    if (live.size() == 0) cleared // releaseNativeHandle
    else if (live.forall(sl => cleared.inFlight.get(sl) != NONE))
      // event "frame-held": Pushing{held: f}
      { ...cleared, held: f }
    else if (not(importOk)) countFailure(cleared)
    else {
      // _prepare imported the frame: new SharedImport (refs = 1)
      val imported = { ...cleared, refs: cleared.refs.put(f, 1) }
      val fanned = live.fold(imported, (acc, sl) => fanOutOne(acc, sl, f))
      release(fanned, f) // shared.release()
    }
  }

  // event "send-settled": outside Polling / Pushing the slot just goes Idle
  // (its queue was dropped by the stop); Pushing{held} routes the held frame
  // after the slot goes Idle; otherwise the slot sends its queued frame.
  pure def handOff(st: State, slot: str, importOk: bool): State =
    if (st.disposed or not(st.started)) st
    else if (st.held != NONE) {
      val h = st.held
      routeFrame(dropPending({ ...st, held: NONE }, slot), h, importOk)
    } else {
      val queued = st.pending.get(slot)
      if (queued == NONE or not(st.present.contains(slot)) or not(HAND_OFF_QUEUED)) st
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

  // event "start" (Idle / Tripped): the count goes to 0 and "open-source"
  // runs; "push" subscribes ("subscribed" → Pushing) and falls back to
  // polling when the subscription fails ("subscribe-failed": create-timer,
  // then the failure is emitted on "error" but not counted); "poll" creates
  // the timer ("timer-started" → Polling).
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

  // event "stop" called by the caller. It does not touch `errors`, so a
  // stopped Tripped receiver stays Tripped (no-op row, transition (i)).
  action stop = s' = stopSource(s)

  // event "dispose"
  action dispose = all {
    not(s.disposed),
    s' = { ...stopSource(s), disposed: true, present: Set() },
  }

  // forwardFrames(target): event "add-target" (refused once Disposed)
  action addForward = all {
    not(s.disposed),
    not(s.present.contains("F")),
    s.inFlight.get("F") == NONE, // a fresh slot object starts idle
    s' = { ...s, present: s.present.union(Set("F")) },
  }

  // forward.dispose() / target "destroyed": unregister, slot event "drop"
  action removeForward = all {
    s.present.contains("F"),
    s' = dropPending({ ...s, present: s.present.exclude(Set("F")) }, "F"),
  }

  // The native push callbacks only fire for a subscription; a late one may
  // still arrive after stop() / dispose(), which the code ignores.
  val pushCallbackPossible: bool =
    s.mode == "push" and (s.subscribed or not(s.started))

  // native push callback → event "frame-pushed": routed while running,
  // released unrouted otherwise
  action framePushed = all {
    pushCallbackPossible,
    s.nextFrame <= MAX_FRAMES,
    nondet importOk = Set(true, false).oneOf()
    val f = s.nextFrame
    val st = { ...s, nextFrame: f + 1 }
    s' = if (st.disposed or not(st.started)) st else routeFrame(st, f, importOk),
  }

  // native push rejection callback → event "push-rejected" (#220): counted
  // while running, a no-op row otherwise
  action pushRejected = all {
    pushCallbackPossible,
    s' =
      if (s.disposed or not(s.started)) s
      else if (COUNT_REJECTIONS) countFailure(s)
      else { ...s, streak: s.streak + 1 },
  }

  // the poll interval fires → event "tick". It fires while an interval is
  // alive; the reducer polls only in Polling (the "poll" effect: drop-latest
  // when every live target is busy, then one native receive).
  action tick = all {
    s.timer,
    nondet outcome = Set("frame", "none", "fail").oneOf()
    nondet importOk = Set(true, false).oneOf()
    val busyAll = s.present.size() > 0 and s.present.forall(sl => s.inFlight.get(sl) != NONE)
    val st = { ...s, receivedWhileStopped: s.receivedWhileStopped or not(s.started) }
    s' =
      if (s.disposed or (TICK_ONLY_WHILE_POLLING and phaseOf(s) != Polling)) s
      else if (TICK_SKIPS_WHEN_BUSY and busyAll) s
      else if (outcome == "fail") countFailure(st)
      else if (outcome == "frame" and s.nextFrame <= MAX_FRAMES)
        routeFrame({ ...st, nextFrame: s.nextFrame + 1 }, s.nextFrame, importOk)
      else st,
  }

  // sendSharedTexture for `slot` settles: release the import, consume the
  // outcome ("delivered" / "failed" are no-op rows once Disposed), then event
  // "send-settled". "delivered" resets the count (and leaves Tripped for
  // Idle, transition (ii)); a failed primary send is counted only while
  // running, and in Idle / Tripped it is reported without counting (#287,
  // transition (iii)); a failed forward send and a "skipped" send do
  // neither.
  action sendSettled(slot: str): bool = all {
    s.inFlight.get(slot) != NONE,
    nondet outcome = Set("delivered", "failed", "skipped").oneOf()
    nondet importOk = Set(true, false).oneOf()
    val f = s.inFlight.get(slot)
    val released = release({ ...s, inFlight: s.inFlight.set(slot, NONE) }, f)
    val settled =
      if (released.disposed) released
      else if (outcome == "delivered")
        { ...released, errors: if (RESET_ON_DELIVERY) 0 else released.errors, streak: 0 }
      else if (outcome == "failed" and slot == "P")
        if (released.started or not(COUNT_ONLY_WHILE_RUNNING)) countFailure(released)
        else released
      else released
    s' = if (settled.disposed) settled else handOff(settled, slot, importOk),
  }

  // Same settle, but releasing the import or consuming the outcome throws:
  // a native release failure, an "error" / "fps" listener throws, or "error"
  // is emitted with no listener. Release and settle each run even when the
  // other throws (#175; the outcome bookkeeping is modeled by `sendSettled`),
  // and "send-settled" runs in a `finally`, so the hand-off still happens
  // (#165, #171); the throw only rejects the _deliverTo promise, which this
  // model does not track.
  action sendSettledThrowing(slot: str): bool = all {
    s.inFlight.get(slot) != NONE,
    nondet importOk = Set(true, false).oneOf()
    val f = s.inFlight.get(slot)
    val st = release({ ...s, inFlight: s.inFlight.set(slot, NONE) }, f)
    s' = if (st.disposed) st else handOff(st, slot, importOk),
  }

  action step = {
    nondet slot = SLOTS.oneOf()
    any {
      start,
      stop,
      dispose,
      addForward,
      removeForward,
      framePushed,
      pushRejected,
      tick,
      sendSettled(slot),
      sendSettledThrowing(slot),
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

  // Every slot's `inFlight` / `pending` pair is one of the R7b slot phases:
  // an idle slot never keeps a queued frame, whether or not the receiver
  // runs (stop() drops the queues, the send that settles hands the queue on).
  val slotsFormOnePhase: bool = SLOTS.forall(sl => slotPhaseOf(s, sl) != SlotInconsistent)

  // The field-derived Tripped phase is only reached through the breaker:
  // a stopped receiver at the threshold did trip since its last start().
  val trippedPhaseHasTrip: bool = phaseOf(s) == Tripped implies s.tripped

  // Reachability witness, violated BY DESIGN on `correct`: "a tripped,
  // stopped receiver stays Tripped". A primary send still in flight at the
  // trip that settles "delivered" resets the count (the `delivered` row out
  // of Tripped), so the fields say Idle again. R7b inherits this edge.
  val deliveryNeverLeavesTripped: bool =
    (s.tripped and not(s.started) and not(s.disposed)) implies phaseOf(s) == Tripped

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
  // announces ReceiverStoppedError (#287).
  val noTripWhileStopped: bool = not(s.trippedWhileStopped)
}

module correct {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = true, STOP_DROPS_SLOT_QUEUES = true, HAND_OFF_QUEUED = true, TICK_ONLY_WHILE_POLLING = true, COUNT_ONLY_WHILE_RUNNING = true).*
}

module bugStopKeepsTimer {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = false, TICK_SKIPS_WHEN_BUSY = true, STOP_DROPS_SLOT_QUEUES = true, HAND_OFF_QUEUED = true, TICK_ONLY_WHILE_POLLING = true, COUNT_ONLY_WHILE_RUNNING = true).*
}

module bugNoFallback {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = false, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = true, STOP_DROPS_SLOT_QUEUES = true, HAND_OFF_QUEUED = true, TICK_ONLY_WHILE_POLLING = true, COUNT_ONLY_WHILE_RUNNING = true).*
}

module bugTickIgnoresBusy {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = false, STOP_DROPS_SLOT_QUEUES = true, HAND_OFF_QUEUED = true, TICK_ONLY_WHILE_POLLING = true, COUNT_ONLY_WHILE_RUNNING = true).*
}

module bugNoBreaker {
  import shared_texture_receiver(BREAKER = false, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = true, STOP_DROPS_SLOT_QUEUES = true, HAND_OFF_QUEUED = true, TICK_ONLY_WHILE_POLLING = true, COUNT_ONLY_WHILE_RUNNING = true).*
}

module bugNoResetOnDelivery {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = false, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = true, STOP_DROPS_SLOT_QUEUES = true, HAND_OFF_QUEUED = true, TICK_ONLY_WHILE_POLLING = true, COUNT_ONLY_WHILE_RUNNING = true).*
}

module bugUncountedRejection {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = false, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = true, STOP_DROPS_SLOT_QUEUES = true, HAND_OFF_QUEUED = true, TICK_ONLY_WHILE_POLLING = true, COUNT_ONLY_WHILE_RUNNING = true).*
}

module bugSilentTrip {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = false, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = true, STOP_DROPS_SLOT_QUEUES = true, HAND_OFF_QUEUED = true, TICK_ONLY_WHILE_POLLING = true, COUNT_ONLY_WHILE_RUNNING = true).*
}

module bugStopKeepsSlotQueue {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = true, STOP_DROPS_SLOT_QUEUES = false, HAND_OFF_QUEUED = true, TICK_ONLY_WHILE_POLLING = true, COUNT_ONLY_WHILE_RUNNING = true).*
}

module bugNoHandOff {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = true, STOP_DROPS_SLOT_QUEUES = true, HAND_OFF_QUEUED = false, TICK_ONLY_WHILE_POLLING = true, COUNT_ONLY_WHILE_RUNNING = true).*
}

module bugStaleTick {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = false, TICK_SKIPS_WHEN_BUSY = true, STOP_DROPS_SLOT_QUEUES = true, HAND_OFF_QUEUED = true, TICK_ONLY_WHILE_POLLING = false, COUNT_ONLY_WHILE_RUNNING = true).*
}

module bugCountWhileStopped {
  import shared_texture_receiver(BREAKER = true, ANNOUNCE_STOP = true, RESET_ON_DELIVERY = true, COUNT_REJECTIONS = true, FALLBACK_TO_POLL = true, STOP_CLEARS_TIMER = true, TICK_SKIPS_WHEN_BUSY = true, STOP_DROPS_SLOT_QUEUES = true, HAND_OFF_QUEUED = true, TICK_ONLY_WHILE_POLLING = true, COUNT_ONLY_WHILE_RUNNING = false).*
}
