// Model of the frame-delivery core of
// packages/renderer/src/shared-texture-receiver.ts (push mode).
//
// Frames are numbered 1, 2, 3, ... in arrival order. One "import" exists per
// frame that reached _fanOut; its refcount mirrors SharedImport.refs. A
// native handle is "held" while the receiver keeps the raw frame (the
// bridge-level `_pending`) and released by releaseNativeHandle.
//
// Two delivery slots: the primary target "P" and one forwardFrames target
// "F". Sends complete asynchronously (`complete(slot)`).
module shared_texture_receiver {
  pure val SLOTS = Set("P", "F")
  pure val NONE = 0
  pure val MAX_FRAMES = 6

  type State = {
    started: bool,
    disposed: bool,
    present: Set[str], // this.slots
    inFlight: str -> int, // frame being sent per slot (NONE = idle)
    pending: str -> int, // slot.pending (NONE = none)
    held: int, // bridge _pending raw frame (NONE = none)
    refs: int -> int, // SharedImport refs per frame
    lastSent: str -> int, // highest frame handed to sendSharedTexture per slot
    nextFrame: int,
    orderViolated: bool,
    sentAfterDispose: bool,
  }

  var s: State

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

  // one iteration of _fanOut's loop
  pure def fanOutOne(st: State, slot: str, f: int): State =
    if (st.inFlight.get(slot) != NONE)
      retain(dropPending(st, slot), f).with_pending(slot, f)
    else
      startSend(retain(dropPending(st, slot), f), slot, f)

  pure def with_pending(st: State, slot: str, f: int): State =
    { ...st, pending: st.pending.set(slot, f) }

  // _dispatchFrame(frame) (all present slots are live targets).
  // this._dropPending() runs first on every path, so an older held frame
  // is never delivered after `f` (#115).
  pure def dispatch(st: State, f: int): State = {
    val cleared = { ...st, held: NONE }
    val live = cleared.present
    if (live.size() == 0) cleared // releaseNativeHandle
    else if (live.forall(sl => cleared.inFlight.get(sl) != NONE))
      // this._pending = frame
      { ...cleared, held: f }
    else {
      // _prepare imported the frame: new SharedImport (refs = 1)
      val imported = { ...cleared, refs: cleared.refs.put(f, 1) }
      val fanned = live.fold(imported, (acc, sl) => fanOutOne(acc, sl, f))
      release(fanned, f) // shared.release()
    }
  }

  // ---- actions ----

  action init = all {
    s' = {
      started: false,
      disposed: false,
      present: Set("P"),
      inFlight: SLOTS.mapBy(_ => NONE),
      pending: SLOTS.mapBy(_ => NONE),
      held: NONE,
      refs: Map(),
      lastSent: SLOTS.mapBy(_ => NONE),
      nextFrame: 1,
      orderViolated: false,
      sentAfterDispose: false,
    },
  }

  // start()
  action start = all {
    not(s.disposed),
    not(s.started),
    s' = { ...s, started: true },
  }

  // stop(): drop held raw frame and every present slot's pending import
  pure def doStop(st: State): State = {
    val cleared = { ...st, started: false, held: NONE }
    cleared.present.fold(cleared, (acc, sl) => dropPending(acc, sl))
  }

  action stop = s' = doStop(s)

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

  // native push callback → _onPushedFrame
  action pushFrame = all {
    s.nextFrame <= MAX_FRAMES,
    val f = s.nextFrame
    val st = { ...s, nextFrame: f + 1 }
    s' = if (st.disposed or not(st.started)) st else dispatch(st, f),
  }

  // _deliverNext(slot)
  pure def deliverNext(st: State, slot: str): State =
    if (st.disposed or not(st.started)) st
    else if (st.held != NONE) {
      val h = st.held
      dispatch(dropPending({ ...st, held: NONE }, slot), h)
    } else {
      val queued = st.pending.get(slot)
      if (queued == NONE or not(st.present.contains(slot))) st
      else startSend({ ...st, pending: st.pending.set(slot, NONE) }, slot, queued)
    }

  // sendSharedTexture for `slot` settles → rest of _deliverTo
  action complete(slot: str): bool = all {
    s.inFlight.get(slot) != NONE,
    val f = s.inFlight.get(slot)
    val st = release({ ...s, inFlight: s.inFlight.set(slot, NONE) }, f)
    s' = if (st.disposed) st else deliverNext(st, slot),
  }

  // Same settle, but releasing the import or consuming the outcome throws:
  // a native release failure, an "error" / "fps" listener throws, or "error"
  // is emitted with no listener. Release and settle each run even when the
  // other throws (#175; the outcome bookkeeping is not modeled here), and
  // _deliverNext runs in a `finally`, so the hand-off still happens (#165,
  // #171); the throw only rejects the _deliverTo promise, which this model
  // does not track.
  action completeThrowing(slot: str): bool = all {
    s.inFlight.get(slot) != NONE,
    val f = s.inFlight.get(slot)
    val st = release({ ...s, inFlight: s.inFlight.set(slot, NONE) }, f)
    s' = if (st.disposed) st else deliverNext(st, slot),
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
}
