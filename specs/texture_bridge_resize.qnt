// Model of TextureBridgeImpl in packages/renderer/src/bridge.ts:
//   - resize() and its rollback (#116), and the native preview tap;
//   - forwardFrames() registrations: the refusal rules, the target's
//     "destroyed" event (delivered on a later tick), forward.dispose(), and
//     settleForward()'s membership check and status dedupe;
//   - the Windows preview poll timer (schedulePreviewPoll / pollPreview /
//     cancelPreviewPoll), modelled with previewPolling = true;
//   - the `_disposed` guards on handlePaint / forwardFrames / resize / dispose.
//
// Phase names for the R8b refactor (#257): the bridge is Live or Disposed
// (`disposed`), the tap is Off / Applied / Polling (`appliedPreview` and
// `pollTimer`).
//
// Native facts the model relies on (packages/native/src/lib.rs):
// - TextureSender.stop() drops the native sender, and with it the preview tap.
// - Every later send()/setPreview() on a stopped sender throws
//   "TextureSender has been stopped".
// - The TextureSender constructor can throw (Spout name collision, device
//   failure); the model lets it fail nondeterministically.
// - Installing the tap (setPreview with a callback) can also throw on a live
//   sender (unsupported platform, pipeline failure, an old binary without
//   setPreview); the model lets the install fail nondeterministically.
//   Removing it (setPreview(0, 0, null)) only throws on a stopped sender.
//
// A forward's async result (forwardSharedTexture's promise) settles on a later
// tick, as its own action. Targets "A" and "B" can each be destroyed; the
// "destroyed" event reaches the bridge on a later tick, also its own action.
//
// Note: the poll timer can outlive the tap. When re-installing the tap after a
// resize fails, applyPreviewTap sets appliedPreview to null but does not
// cancel a timer that is already armed. That is harmless only because
// pollPreview() checks `_disposed` / `appliedPreview` before polling; the
// bugPollWithoutTap main shows the guard is what keeps it safe.
//
//   invariant                        | correct | bug module
//   ---------------------------------+---------+---------------------------
//   liveBridgeHasLiveSender          | holds   | bugRollbackStaysAlive
//   appliedMatchesSender             | holds   | bugSkipReapply
//   paintsDoNotFail                  | holds   | bugRollbackStaysAlive
//   noSendAfterDispose               | holds   | bugPaintAfterDispose
//   statusOnlyForRegisteredForwards  | holds   | bugSettleUnregistered
//   statusOnlyOnChange               | holds   | bugNoDedupe
//   deadTargetsArePruned             | holds   | bugAcceptDeadTarget
//   noTimerAfterDispose              | holds   | bugKeepTimerOnDispose
//   noPollWithoutTap                 | holds   | bugPollWithoutTap
//
// Holds (expect "[ok] No violation found"):
//   for inv in liveBridgeHasLiveSender appliedMatchesSender paintsDoNotFail noSendAfterDispose \
//     statusOnlyForRegisteredForwards statusOnlyOnChange deadTargetsArePruned noTimerAfterDispose \
//     noPollWithoutTap; do
//     pnpm exec quint run specs/texture_bridge_resize.qnt --main=correct \
//       --invariant=$inv --max-steps=12 --max-samples=30000 --seed=1; done
//
// Violated (expect "[violation] Found an issue"):
//   pnpm exec quint run specs/texture_bridge_resize.qnt --main=bugRollbackStaysAlive --invariant=liveBridgeHasLiveSender --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_bridge_resize.qnt --main=bugRollbackStaysAlive --invariant=paintsDoNotFail --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_bridge_resize.qnt --main=bugSkipReapply --invariant=appliedMatchesSender --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_bridge_resize.qnt --main=bugPaintAfterDispose --invariant=noSendAfterDispose --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_bridge_resize.qnt --main=bugSettleUnregistered --invariant=statusOnlyForRegisteredForwards --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_bridge_resize.qnt --main=bugNoDedupe --invariant=statusOnlyOnChange --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_bridge_resize.qnt --main=bugAcceptDeadTarget --invariant=deadTargetsArePruned --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_bridge_resize.qnt --main=bugKeepTimerOnDispose --invariant=noTimerAfterDispose --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_bridge_resize.qnt --main=bugPollWithoutTap --invariant=noPollWithoutTap --max-steps=12 --max-samples=30000 --seed=1
module texture_bridge_resize {
  // ---- bug switches (all false in `correct`) ----
  // rollbackResize keeps the bridge alive on the stopped sender (before #116).
  const ROLLBACK_STAYS_ALIVE: bool
  // resize does not reapplyPreviewTap on the fresh sender.
  const SKIP_REAPPLY: bool
  // handlePaint has no `_disposed` early return.
  const PAINT_AFTER_DISPOSE: bool
  // settleForward has no `entries.has(entry)` check.
  const SETTLE_UNREGISTERED: bool
  // settleForward reports every result, not only a change of lastStatus.
  const NO_DEDUPE: bool
  // forwardFrames registers a target that is already destroyed.
  const ACCEPT_DEAD_TARGET: bool
  // dispose() does not cancelPreviewPoll().
  const KEEP_TIMER_ON_DISPOSE: bool
  // pollPreview() has no `_disposed` / `appliedPreview` guard.
  const POLL_WITHOUT_TAP: bool

  pure val TARGETS = Set("A", "B")
  pure val MAX_ENTRIES = 3
  pure val ENTRY_IDS = 1.to(MAX_ENTRIES)

  // lastStatus: "none" before the first result settles, then "ok" / "failed".
  type Entry = { target: str, registered: bool, lastStatus: str }
  type Settle = { entry: int, outcome: str }
  type Ghost = {
    sentAfterDispose: bool, // a paint reached the sender after dispose()
    statusForReleased: bool, // a status was reported for an entry no longer registered
    repeatedStatus: bool, // a status was reported that equals the last one
    polledWithoutTap: bool, // sender.pollPreview() ran with no tap or after dispose
  }

  type State = {
    disposed: bool,
    senderStopped: bool, // this.sender.isStopped()
    senderHasTap: bool, // the native tap is installed on this.sender
    appliedPreview: bool, // this.appliedPreview !== null
    previewEntries: int, // this.previewEntries.size
    errorsPerFrame: bool, // the last paint emitted "error"
    entries: int -> Entry, // this.forwardEntries (registered) by registration id
    nextEntry: int,
    targetDead: str -> bool, // target.isDestroyed()
    destroyedPending: Set[str], // "destroyed" fired natively, not yet delivered
    inflight: Set[Settle], // forwardSharedTexture promises not yet settled
    pollTimer: bool, // this.previewPollTimer !== null
    g: Ghost,
  }

  var s: State

  action init = all {
    s' = {
      disposed: false,
      senderStopped: false,
      senderHasTap: false,
      appliedPreview: false,
      previewEntries: 0,
      errorsPerFrame: false,
      entries: Map(),
      nextEntry: 1,
      targetDead: TARGETS.mapBy(_ => false),
      destroyedPending: Set(),
      inflight: Set(),
      pollTimer: false,
      g: { sentAfterDispose: false, statusForReleased: false, repeatedStatus: false, polledWithoutTap: false },
    },
  }

  // ---- preview tap ----

  // applyPreviewTap(): skipped when wanted === applied. Removing the tap also
  // cancels the poll; a failed install leaves appliedPreview null and does not
  // touch the timer (see the header note).
  pure def applyTap(st: State, installOk: bool): State =
    if (st.disposed) st
    else {
      val wanted = st.previewEntries > 0
      if (wanted == st.appliedPreview) st
      else if (not(wanted)) { ...st, appliedPreview: false, senderHasTap: false, pollTimer: false }
      else if (st.senderStopped or not(installOk)) { ...st, appliedPreview: false } // setPreview threw
      else { ...st, appliedPreview: true, senderHasTap: true }
    }

  // forwardPreviewFrames(...)
  action addPreview = all {
    not(s.disposed),
    s.previewEntries < 2,
    nondet installOk = Set(true, false).oneOf()
    s' = applyTap({ ...s, previewEntries: s.previewEntries + 1 }, installOk),
  }

  // A preview forward's dispose() (or its target's "destroyed").
  action removePreview = all {
    s.previewEntries > 0,
    s' = applyTap({ ...s, previewEntries: s.previewEntries - 1 }, true),
  }

  // A fresh sender, tap re-installed through reapplyPreviewTap().
  pure def freshSender(st: State, installOk: bool): State =
    if (SKIP_REAPPLY) { ...st, senderStopped: false, senderHasTap: false }
    else applyTap({ ...st, senderStopped: false, senderHasTap: false, appliedPreview: false }, installOk)

  // dispose(): forwards cleared, poll cancelled, tap detached, sender stopped.
  pure def disposeState(st: State): State = {
    ...st,
    disposed: true,
    senderStopped: true,
    senderHasTap: false,
    appliedPreview: false,
    previewEntries: 0,
    entries: st.entries.keys().mapBy(e => { ...st.entries.get(e), registered: false }),
    pollTimer: if (KEEP_TIMER_ON_DISPOSE) st.pollTimer else false,
  }

  // ---- resize ----

  // resize(): stop the old sender, build a new one; on failure rebuild one
  // with the previous size; if that throws too, the bridge disposes itself
  // (#116) and the AggregateError escapes.
  action resize = all {
    not(s.disposed),
    nondet newOk = Set(true, false).oneOf()
    nondet fallbackOk = Set(true, false).oneOf()
    nondet installOk = Set(true, false).oneOf()
    val stopped = { ...s, senderStopped: true, senderHasTap: false }
    s' =
      if (newOk) freshSender(stopped, installOk)
      else if (fallbackOk) freshSender(stopped, installOk)
      else if (ROLLBACK_STAYS_ALIVE) stopped
      else disposeState(stopped), // createSender(prev) threw too
  }

  // ---- forwardFrames ----

  // forwardFrames(target): refused (inert handle) after dispose or for a
  // destroyed target; otherwise registered with lastStatus "none".
  action forwardFrames = all {
    s.nextEntry <= MAX_ENTRIES,
    nondet t = TARGETS.oneOf()
    val refused = s.disposed or (s.targetDead.get(t) and not(ACCEPT_DEAD_TARGET))
    s' =
      if (refused) s
      else {
        ...s,
        entries: s.entries.put(s.nextEntry, { target: t, registered: true, lastStatus: "none" }),
        nextEntry: s.nextEntry + 1,
      },
  }

  // forward.dispose(): idempotent removal from the set.
  action disposeForward = all {
    nondet e = ENTRY_IDS.oneOf()
    all {
      s.entries.keys().contains(e),
      s.entries.get(e).registered,
      s' = { ...s, entries: s.entries.set(e, { ...s.entries.get(e), registered: false }) },
    },
  }

  // The target WebContents dies; isDestroyed() is true at once, the
  // "destroyed" event reaches the bridge later.
  action destroyTarget = all {
    nondet t = TARGETS.oneOf()
    all {
      not(s.targetDead.get(t)),
      s' = { ...s, targetDead: s.targetDead.set(t, true), destroyedPending: s.destroyedPending.union(Set(t)) },
    },
  }

  // entry.onDestroyed: deletes every registration of that target. After
  // dispose() the listener is unhooked; deleting from the cleared set is a
  // no-op, so the model keeps the same body.
  action deliverDestroyed = all {
    nondet t = TARGETS.oneOf()
    all {
      s.destroyedPending.contains(t),
      s' = {
        ...s,
        destroyedPending: s.destroyedPending.exclude(Set(t)),
        entries: s.entries.keys().mapBy(e => {
          val en = s.entries.get(e)
          if (en.target == t) { ...en, registered: false } else en
        }),
      },
    },
  }

  // forwardSharedTexture's promise settles: settleForward(entry, outcome).
  action settle = all {
    s.inflight.size() > 0,
    nondet r = s.inflight.oneOf()
    val en = s.entries.get(r.entry)
    val reported = (en.registered or SETTLE_UNREGISTERED) and (r.outcome != en.lastStatus or NO_DEDUPE)
    s' = {
      ...s,
      inflight: s.inflight.exclude(Set(r)),
      entries: if (reported) s.entries.set(r.entry, { ...en, lastStatus: r.outcome }) else s.entries,
      g: {
        ...s.g,
        statusForReleased: s.g.statusForReleased or (reported and not(en.registered)),
        repeatedStatus: s.g.repeatedStatus or (reported and r.outcome == en.lastStatus),
      },
    },
  }

  // ---- paint ----

  // handlePaint(): returns at once after dispose. Otherwise each registered
  // forward starts an async forward (a destroyed target fails; others may),
  // the native send fails on a stopped sender ("error"), and the Windows poll
  // is armed while the tap is applied.
  action paint = all {
    nondet failing = ENTRY_IDS.powerset().oneOf()
    val active = not(s.disposed) or PAINT_AFTER_DISPOSE
    val registered = s.entries.keys().filter(e => s.entries.get(e).registered)
    val started = registered.map(e => {
      entry: e,
      outcome: if (s.targetDead.get(s.entries.get(e).target) or failing.contains(e)) "failed" else "ok",
    })
    s' =
      if (not(active)) s
      else {
        ...s,
        inflight: s.inflight.union(started),
        errorsPerFrame: s.senderStopped,
        pollTimer: s.pollTimer or s.appliedPreview,
        g: { ...s.g, sentAfterDispose: s.g.sentAfterDispose or s.disposed },
      },
  }

  // The poll timer fires: pollPreview() returns unless the tap is applied on a
  // live bridge; a pending readback re-arms the poll.
  action pollFire = all {
    s.pollTimer,
    nondet stillPending = Set(true, false).oneOf()
    val guarded = s.disposed or not(s.appliedPreview)
    val polls = not(guarded) or POLL_WITHOUT_TAP
    s' = {
      ...s,
      pollTimer: polls and stillPending and s.appliedPreview,
      g: { ...s.g, polledWithoutTap: s.g.polledWithoutTap or (polls and guarded) },
    },
  }

  action dispose = all {
    not(s.disposed),
    s' = disposeState(s),
  }

  action step = any {
    addPreview, removePreview, resize, forwardFrames, disposeForward, destroyTarget, deliverDestroyed,
    settle, paint, pollFire, dispose,
  }

  // ---- invariants ----

  // A live bridge always owns a live sender.
  val liveBridgeHasLiveSender: bool = s.disposed or not(s.senderStopped)

  // appliedPreview describes the sender actually in use.
  val appliedMatchesSender: bool = s.appliedPreview == s.senderHasTap

  // A live bridge does not fail every paint.
  val paintsDoNotFail: bool = not(s.errorsPerFrame)

  // Nothing reaches the stopped sender after dispose().
  val noSendAfterDispose: bool = not(s.g.sentAfterDispose)

  // forwardStatus / onStatus are only reported for a live registration.
  val statusOnlyForRegisteredForwards: bool = not(s.g.statusForReleased)

  // A status is reported only when it differs from the last one reported.
  val statusOnlyOnChange: bool = not(s.g.repeatedStatus)

  // A registration on a destroyed target is always on its way out: its
  // "destroyed" event is still pending.
  val deadTargetsArePruned: bool = s.entries.keys().forall(e => {
    val en = s.entries.get(e)
    not(en.registered and s.targetDead.get(en.target)) or s.destroyedPending.contains(en.target)
  })

  // A disposed bridge holds no poll timer.
  val noTimerAfterDispose: bool = not(s.disposed and s.pollTimer)

  // sender.pollPreview() only runs while the tap is applied on a live bridge.
  val noPollWithoutTap: bool = not(s.g.polledWithoutTap)
}

module correct {
  import texture_bridge_resize(ROLLBACK_STAYS_ALIVE = false, SKIP_REAPPLY = false, PAINT_AFTER_DISPOSE = false, SETTLE_UNREGISTERED = false, NO_DEDUPE = false, ACCEPT_DEAD_TARGET = false, KEEP_TIMER_ON_DISPOSE = false, POLL_WITHOUT_TAP = false).*
}

module bugRollbackStaysAlive {
  import texture_bridge_resize(ROLLBACK_STAYS_ALIVE = true, SKIP_REAPPLY = false, PAINT_AFTER_DISPOSE = false, SETTLE_UNREGISTERED = false, NO_DEDUPE = false, ACCEPT_DEAD_TARGET = false, KEEP_TIMER_ON_DISPOSE = false, POLL_WITHOUT_TAP = false).*
}

module bugSkipReapply {
  import texture_bridge_resize(ROLLBACK_STAYS_ALIVE = false, SKIP_REAPPLY = true, PAINT_AFTER_DISPOSE = false, SETTLE_UNREGISTERED = false, NO_DEDUPE = false, ACCEPT_DEAD_TARGET = false, KEEP_TIMER_ON_DISPOSE = false, POLL_WITHOUT_TAP = false).*
}

module bugPaintAfterDispose {
  import texture_bridge_resize(ROLLBACK_STAYS_ALIVE = false, SKIP_REAPPLY = false, PAINT_AFTER_DISPOSE = true, SETTLE_UNREGISTERED = false, NO_DEDUPE = false, ACCEPT_DEAD_TARGET = false, KEEP_TIMER_ON_DISPOSE = false, POLL_WITHOUT_TAP = false).*
}

module bugSettleUnregistered {
  import texture_bridge_resize(ROLLBACK_STAYS_ALIVE = false, SKIP_REAPPLY = false, PAINT_AFTER_DISPOSE = false, SETTLE_UNREGISTERED = true, NO_DEDUPE = false, ACCEPT_DEAD_TARGET = false, KEEP_TIMER_ON_DISPOSE = false, POLL_WITHOUT_TAP = false).*
}

module bugNoDedupe {
  import texture_bridge_resize(ROLLBACK_STAYS_ALIVE = false, SKIP_REAPPLY = false, PAINT_AFTER_DISPOSE = false, SETTLE_UNREGISTERED = false, NO_DEDUPE = true, ACCEPT_DEAD_TARGET = false, KEEP_TIMER_ON_DISPOSE = false, POLL_WITHOUT_TAP = false).*
}

module bugAcceptDeadTarget {
  import texture_bridge_resize(ROLLBACK_STAYS_ALIVE = false, SKIP_REAPPLY = false, PAINT_AFTER_DISPOSE = false, SETTLE_UNREGISTERED = false, NO_DEDUPE = false, ACCEPT_DEAD_TARGET = true, KEEP_TIMER_ON_DISPOSE = false, POLL_WITHOUT_TAP = false).*
}

module bugKeepTimerOnDispose {
  import texture_bridge_resize(ROLLBACK_STAYS_ALIVE = false, SKIP_REAPPLY = false, PAINT_AFTER_DISPOSE = false, SETTLE_UNREGISTERED = false, NO_DEDUPE = false, ACCEPT_DEAD_TARGET = false, KEEP_TIMER_ON_DISPOSE = true, POLL_WITHOUT_TAP = false).*
}

module bugPollWithoutTap {
  import texture_bridge_resize(ROLLBACK_STAYS_ALIVE = false, SKIP_REAPPLY = false, PAINT_AFTER_DISPOSE = false, SETTLE_UNREGISTERED = false, NO_DEDUPE = false, ACCEPT_DEAD_TARGET = false, KEEP_TIMER_ON_DISPOSE = false, POLL_WITHOUT_TAP = true).*
}
