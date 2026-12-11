// Model of `TextureSender`'s preview tap in packages/native/src/lib.rs
// (`set_preview`, `create_preview_sink`, `PreviewTap`, `stop`, GC drop) and
// of the platform `Sender::set_preview` / `Drop` in src/mac/mod.rs and
// src/win/mod.rs. It is the groundwork for R9b (#259), which moves the sender
// to a `sender_phase.rs` enum `Live { sender, tap: Off | On } | Stopped`
// with ordered teardown effects and a `TapCell { Attached, Detached }`.
//
// What is modelled:
//
//   phase                 | code
//   ----------------------+-------------------------------------------------
//   Live                  | `inner: Some(sender)`
//   Stopped               | `inner: None` after `stop()`
//   Dropped               | the JS object was finalized without `stop()`
//   native = tap          | the sink the C side invokes (`preview_callback`)
//   rustTap = tap         | `preview_tap: Some(PreviewTap)` on the JS side
//   detached contains tap | `PreviewTap.detached` was set (`detach()`)
//   queue                 | the TSFN's JS-thread queue (Node, unbounded)
//   gate                  | `PreviewGate` (PREVIEW_QUEUE_SIZE = 2 per tap)
//
// Each public call (`setPreview`, `stop`) and each TSFN dispatch runs on the
// JS thread and is atomic here. The native thread (`nativeDeliver`: the
// Metal completion handler on macOS) can run between any two of them. On
// macOS the C side invokes the sink under the preview mutex, and
// `syphon_bridge_set_preview` / `syphon_bridge_destroy` swap or clear it
// under the same mutex, so once they return the old sink is not running.
// On Windows the sink runs synchronously inside `send` / `pollPreview` on
// the JS thread, which is a subset of these interleavings.
//
// `set_preview(callback)` creates a new tap, asks the platform to swap the
// sink, and then detaches the old tap. A platform failure either clears the
// sink itself (macOS -2) or refuses without touching it (Windows); the code
// then calls `set_preview(0, 0, None)` so that the old tap is never detached
// while the native side still invokes it, and detaches the new tap.
//
// A detached tap's TSFN is released, not aborted: queued items are still
// dispatched (and their payloads freed) but skip the user callback. An
// aborted TSFN would hand every queued item to a null env, which napi-rs 2
// does not free.
//
// GC drop without `stop()`: `TextureSender` has no `Drop`. Its fields drop
// in declaration order: `inner` (the platform `Sender::drop` destroys the
// handle, a barrier) and with it the sink box, then `preview_tap`, which is
// dropped WITHOUT `detach()`. Frames already queued then still reach the
// user callback after the object is gone (`deliveredAfterDrop`). The
// documented contract only covers `setPreview` replacing a callback and
// `stop()`, so this is an observation, not an invariant; R9b decides
// whether `Drop` should detach.
//
//   invariant                     | correct | bug module
//   ------------------------------+---------+------------------------------------
//   noCallbackAfterDetach         | holds   | bugNoDetachedFlag
//   everyFrameFreedOnce           | holds   | bugAbortOnDetach
//   atMostOneAttached             | holds   | bugKeepOldOnReplace
//   detachOnlyAfterNativeStopped  | holds   | bugDetachBeforeDestroy, bugFailKeepsOldSink (design rule, see below)
//   noUseAfterFree                | holds   | bugFreeBoxBeforeDestroy
//   noNativeUseAfterStop          | holds   | bugStopKeepsInner
//
// `detachOnlyAfterNativeStopped` encodes the rule in `PreviewTap::detach`'s
// doc comment ("must run only after the native side no longer invokes the
// tap's sink"). Breaking it is not observable today: frames the old sink
// queues after an early detach are skipped like any stale frame. The rule
// keeps teardown order explicit for R9b.
//
// Holds (expect "[ok] No violation found"):
//   for inv in noCallbackAfterDetach everyFrameFreedOnce atMostOneAttached detachOnlyAfterNativeStopped noUseAfterFree noNativeUseAfterStop; do
//     pnpm exec quint run specs/texture_sender_preview.qnt --main=correct \
//       --invariant=$inv --max-steps=12 --max-samples=30000 --seed=1; done
//
// Violated (expect "[violation] Found an issue"):
//   pnpm exec quint run specs/texture_sender_preview.qnt --main=correct --invariant=neverDeliveredAfterDrop --max-steps=12 --max-samples=30000 --seed=1   (witness, violated by design)
//   pnpm exec quint run specs/texture_sender_preview.qnt --main=bugNoDetachedFlag --invariant=noCallbackAfterDetach --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_sender_preview.qnt --main=bugAbortOnDetach --invariant=everyFrameFreedOnce --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_sender_preview.qnt --main=bugKeepOldOnReplace --invariant=atMostOneAttached --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_sender_preview.qnt --main=bugDetachBeforeDestroy --invariant=detachOnlyAfterNativeStopped --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_sender_preview.qnt --main=bugFailKeepsOldSink --invariant=detachOnlyAfterNativeStopped --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_sender_preview.qnt --main=bugFreeBoxBeforeDestroy --invariant=noUseAfterFree --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_sender_preview.qnt --main=bugStopKeepsInner --invariant=noNativeUseAfterStop --max-steps=12 --max-samples=30000 --seed=1
module texture_sender_preview {
  // A detached delivery skips the user callback (`js_detached` check). False: it calls it.
  const DETACHED_FLAG: bool
  // Detaching aborts the TSFN instead of releasing it. True: queued payloads leak.
  const ABORT_ON_DETACH: bool
  // A successful replace detaches the previous tap. False: it stays attached.
  const DETACH_OLD_ON_REPLACE: bool
  // A failed set_preview clears the native sink (`set_preview(0, 0, None)`)
  // before detaching the old tap. False: a refused swap keeps the old sink installed.
  const CLEAR_ON_FAIL: bool
  // `stop()` destroys the native sender (barrier) before detaching the tap.
  // False: it detaches first while the native side may still invoke the sink.
  const DESTROY_BEFORE_DETACH: bool
  // The sink box is freed after the native side stops invoking it (field drop
  // after `Sender::drop`). False: it is freed first, and destroy runs later.
  const FREE_BOX_AFTER_DESTROY: bool
  // `stop()` takes `inner`. False: the native sender stays reachable after stop.
  const STOP_TAKES_INNER: bool

  pure val NONE = 0
  pure val MAX_TAPS = 3
  pure val MAX_FRAMES = 6
  pure val GATE_SIZE = 2

  type Phase = Live | Stopped | Dropping | Dropped
  type Item = { tap: int, frame: int }

  type State = {
    phase: Phase,
    nativeAlive: bool,      // the platform sender exists (`inner` reachable)
    native: int,            // the tap whose sink the native side invokes
    rustTap: int,           // `preview_tap`
    taps: Set[int],         // every tap created
    detached: Set[int],
    boxFreed: Set[int],     // sink boxes freed (`preview_callback` dropped)
    queue: List[Item],
    gate: int -> int,
    nextTap: int,
    nextFrame: int,
    freed: int -> int,      // payload frees per frame
    // ghosts
    staleDelivered: bool,
    deliveredAfterDrop: bool,
    detachWhileNativeLive: bool,
    uafInvoke: bool,
    nativeUsedAfterStop: bool,
  }

  var s: State

  // ---- helpers ----

  pure def freeFrame(st: State, f: int): State =
    { ...st, freed: st.freed.put(f, st.freed.get(f) + 1) }

  // Detach `tap` (PreviewTap::detach). Records a design-rule breach when the
  // native side still invokes its sink. ABORT_ON_DETACH drops the tap's queued
  // items without freeing them (napi-rs 2's null-env path).
  pure def detach(st: State, tap: int): State =
    if (tap == NONE) st
    else {
      val marked = {
        ...st,
        detached: st.detached.union(Set(tap)),
        detachWhileNativeLive: st.detachWhileNativeLive or st.native == tap,
      }
      if (ABORT_ON_DETACH)
        { ...marked, queue: marked.queue.select(it => it.tap != tap) }
      else marked
    }

  // The native side stops invoking its sink and frees the box (Rust drops the
  // previous `preview_callback` after the C setter returns).
  pure def clearNative(st: State): State =
    if (st.native == NONE) st
    else { ...st, native: NONE, boxFreed: st.boxFreed.union(Set(st.native)) }

  pure def installNative(st: State, tap: int): State =
    { ...clearNative(st), native: tap }

  // ---- JS-thread public calls ----

  action setPreviewOn = all {
    s.phase == Live,
    s.nextTap <= MAX_TAPS,
    nondet outcome = Set("ok", "cleared", "refused").oneOf()
    val tap = s.nextTap
    val created = {
      ...s,
      nextTap: s.nextTap + 1,
      taps: s.taps.union(Set(tap)),
      gate: s.gate.put(tap, 0),
    }
    val old = s.rustTap
    s' = if (outcome == "ok") {
      val swapped = installNative(created, tap)
      val detachedOld = if (DETACH_OLD_ON_REPLACE) detach(swapped, old) else swapped
      { ...detachedOld, rustTap: tap }
    } else {
      // "cleared": macOS -2, the C side already dropped the sink.
      // "refused": Windows, the old sink is still installed.
      val afterPlatform = if (outcome == "cleared") clearNative(created) else created
      val cleared = if (CLEAR_ON_FAIL) clearNative(afterPlatform) else afterPlatform
      // The new tap's box was never installed: freed with `next`.
      val newBoxGone = { ...cleared, boxFreed: cleared.boxFreed.union(Set(tap)) }
      val oldDetached = detach(newBoxGone, old)
      { ...detach(oldDetached, tap), rustTap: NONE }
    },
  }

  action setPreviewOff = all {
    s.phase == Live,
    s' = { ...detach(clearNative(s), s.rustTap), rustTap: NONE },
  }

  action stop = all {
    s.phase == Live,
    s' = {
      val taken = if (STOP_TAKES_INNER) { ...s, nativeAlive: false } else s
      val torn =
        if (DESTROY_BEFORE_DETACH) detach(clearNative(taken), s.rustTap)
        else clearNative(detach(taken, s.rustTap))
      if (STOP_TAKES_INNER) { ...torn, phase: Stopped, rustTap: NONE }
      // The sender survives stop: its native sink is still installed.
      else { ...detach(taken, s.rustTap), phase: Stopped, rustTap: NONE }
    },
  }

  // A public call that reaches the native sender (`send` / `pollPreview`).
  action send = all {
    s.nativeAlive,
    s' = { ...s, nativeUsedAfterStop: s.nativeUsedAfterStop or s.phase != Live },
  }

  // GC finalizes the object without `stop()`. `preview_tap` is dropped
  // without `detach()`.
  action gcDrop = all {
    s.phase == Live or s.phase == Stopped,
    s' = if (FREE_BOX_AFTER_DESTROY) {
      { ...clearNative(s), phase: Dropped, nativeAlive: false, rustTap: NONE }
    } else {
      // Box freed first; the native destroy happens in `finishDrop`.
      val freedBox = if (s.native == NONE) s else { ...s, boxFreed: s.boxFreed.union(Set(s.native)) }
      { ...freedBox, phase: Dropping, rustTap: NONE }
    },
  }

  action finishDrop = all {
    s.phase == Dropping,
    s' = { ...s, native: NONE, nativeAlive: false, phase: Dropped },
  }

  // ---- native thread ----

  action nativeDeliver = all {
    s.native != NONE,
    s.nextFrame <= MAX_FRAMES,
    val tap = s.native
    if (s.boxFreed.contains(tap)) {
      s' = { ...s, uafInvoke: true }
    } else if (s.gate.get(tap) >= GATE_SIZE) {
      // Gate full: the frame is dropped before it is copied.
      s' = s
    } else {
      nondet callOk = Set(true, false).oneOf()
      val f = s.nextFrame
      val alloc = { ...s, nextFrame: f + 1, freed: s.freed.put(f, 0) }
      if (callOk) {
        s' = {
          ...alloc,
          queue: alloc.queue.append({ tap: tap, frame: f }),
          gate: alloc.gate.put(tap, alloc.gate.get(tap) + 1),
        }
      } else {
        // A failed call drops the payload and returns the slot.
        s' = freeFrame(alloc, f)
      }
    },
  }

  // ---- JS thread: one TSFN dispatch ----

  action dispatch = all {
    s.queue.length() > 0,
    val it = s.queue.head()
    val popped = {
      ...s,
      queue: s.queue.tail(),
      gate: s.gate.put(it.tap, s.gate.get(it.tap) - 1),
    }
    val freedIt = freeFrame(popped, it.frame)
    val skip = DETACHED_FLAG and s.detached.contains(it.tap)
    s' = if (skip) freedIt
    else {
      ...freedIt,
      staleDelivered: freedIt.staleDelivered or s.detached.contains(it.tap),
      deliveredAfterDrop: freedIt.deliveredAfterDrop or s.phase == Dropped,
    },
  }

  action init = s' = {
    phase: Live,
    nativeAlive: true,
    native: NONE,
    rustTap: NONE,
    taps: Set(),
    detached: Set(),
    boxFreed: Set(),
    queue: List(),
    gate: Map(),
    nextTap: 1,
    nextFrame: 1,
    freed: Map(),
    staleDelivered: false,
    deliveredAfterDrop: false,
    detachWhileNativeLive: false,
    uafInvoke: false,
    nativeUsedAfterStop: false,
  }

  action step = any { setPreviewOn, setPreviewOff, stop, send, gcDrop, finishDrop, nativeDeliver, dispatch }

  // ---- invariants ----

  // A detached tap's callback is never invoked (setPreview replace / null, stop).
  val noCallbackAfterDetach = not(s.staleDelivered)

  // Every payload is freed exactly once: at most once ever, and exactly once
  // once it is no longer queued.
  val everyFrameFreedOnce = s.freed.keys().forall(f => and {
    s.freed.get(f) <= 1,
    s.queue.select(it => it.frame == f).length() == 0 implies s.freed.get(f) == 1,
  })

  // At most one tap is attached at a time.
  val atMostOneAttached = s.taps.exclude(s.detached).size() <= 1

  // A tap is detached only once the native side no longer invokes its sink.
  val detachOnlyAfterNativeStopped = and {
    not(s.detachWhileNativeLive),
    not(s.detached.contains(s.native)),
  }

  // The native side never invokes a freed sink box.
  val noUseAfterFree = not(s.uafInvoke)

  // No public call reaches the native sender after stop().
  val noNativeUseAfterStop = not(s.nativeUsedAfterStop)

  // Reachability witness, violated on `correct` by design (not a bug): a GC
  // drop without stop() still delivers already-queued frames to the user
  // callback (see the header). Kept so the observation stays checked.
  val neverDeliveredAfterDrop = not(s.deliveredAfterDrop)
}

module correct {
  import texture_sender_preview(DETACHED_FLAG = true, ABORT_ON_DETACH = false, DETACH_OLD_ON_REPLACE = true, CLEAR_ON_FAIL = true, DESTROY_BEFORE_DETACH = true, FREE_BOX_AFTER_DESTROY = true, STOP_TAKES_INNER = true).*
}

module bugNoDetachedFlag {
  import texture_sender_preview(DETACHED_FLAG = false, ABORT_ON_DETACH = false, DETACH_OLD_ON_REPLACE = true, CLEAR_ON_FAIL = true, DESTROY_BEFORE_DETACH = true, FREE_BOX_AFTER_DESTROY = true, STOP_TAKES_INNER = true).*
}

module bugAbortOnDetach {
  import texture_sender_preview(DETACHED_FLAG = true, ABORT_ON_DETACH = true, DETACH_OLD_ON_REPLACE = true, CLEAR_ON_FAIL = true, DESTROY_BEFORE_DETACH = true, FREE_BOX_AFTER_DESTROY = true, STOP_TAKES_INNER = true).*
}

module bugKeepOldOnReplace {
  import texture_sender_preview(DETACHED_FLAG = true, ABORT_ON_DETACH = false, DETACH_OLD_ON_REPLACE = false, CLEAR_ON_FAIL = true, DESTROY_BEFORE_DETACH = true, FREE_BOX_AFTER_DESTROY = true, STOP_TAKES_INNER = true).*
}

module bugFailKeepsOldSink {
  import texture_sender_preview(DETACHED_FLAG = true, ABORT_ON_DETACH = false, DETACH_OLD_ON_REPLACE = true, CLEAR_ON_FAIL = false, DESTROY_BEFORE_DETACH = true, FREE_BOX_AFTER_DESTROY = true, STOP_TAKES_INNER = true).*
}

module bugDetachBeforeDestroy {
  import texture_sender_preview(DETACHED_FLAG = true, ABORT_ON_DETACH = false, DETACH_OLD_ON_REPLACE = true, CLEAR_ON_FAIL = true, DESTROY_BEFORE_DETACH = false, FREE_BOX_AFTER_DESTROY = true, STOP_TAKES_INNER = true).*
}

module bugFreeBoxBeforeDestroy {
  import texture_sender_preview(DETACHED_FLAG = true, ABORT_ON_DETACH = false, DETACH_OLD_ON_REPLACE = true, CLEAR_ON_FAIL = true, DESTROY_BEFORE_DETACH = true, FREE_BOX_AFTER_DESTROY = false, STOP_TAKES_INNER = true).*
}

module bugStopKeepsInner {
  import texture_sender_preview(DETACHED_FLAG = true, ABORT_ON_DETACH = false, DETACH_OLD_ON_REPLACE = true, CLEAR_ON_FAIL = true, DESTROY_BEFORE_DETACH = true, FREE_BOX_AFTER_DESTROY = true, STOP_TAKES_INNER = false).*
}
