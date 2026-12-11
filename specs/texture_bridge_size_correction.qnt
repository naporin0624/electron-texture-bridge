// Model of the codedSize correction in packages/renderer/src/bridge.ts
// (TextureBridgeImpl.correctFrameSize) and frame-size-correction.ts (#111,
// #189). One axis only: width and height are corrected independently by the
// same rule.
//
// The correction only runs when it is enabled: Windows, Electron >= 41
// (unit-scale policy, DIP == px) and `correctFrameSize` not `false`. When it
// is disabled no action below touches the window; the model covers the
// enabled case.
//
// Environment (Windows, fractional display scaling): the offscreen window
// paints frames of `render(windowSize)` pixels, which can be off by a small
// quirk (1921 for 1920 at 150%), or clamped to the display (the #102 case:
// 1080 for 1920). Frames arrive in order. Frames painted before a setSize can
// still arrive after it (`pending`); at most SETTLE frames are in flight at
// any time (assumption: Chromium's OSR pipeline depth; the reporter saw the
// size settle in about 40 ms). A paint does not say which window size it was
// painted for.
//
// Rule under test:
//   paint(coded):
//     disposed                       -> nothing
//     settle > 0                     -> settle -= 1 (may be a frame painted
//                                       before our last setSize)
//     d = coded - requested
//     target = |d| > MAX_DELTA ? requested   (a real clamp: undo our own
//                                             correction, never chase it)
//                              : max(1, windowSize - d)
//     d == 0 or target == windowSize -> nothing
//     attempts >= MAX_ATTEMPTS       -> nothing
//     else setSize(target), attempts += 1, settle = SETTLE
//   resize(n): setSize(n), attempts = 0, settle = SETTLE
//
//   invariant             | correct | bug module
//   ----------------------+---------+-------------------
//   attemptsBounded       | holds   | bugNoCap (attemptsCappedTest)
//   driftBounded          | holds   | bugNoClampGuard
//   clampLeftAlone        | holds   | bugNoClampGuard
//   noSetSizeAfterDispose | holds   | bugNoDisposeGuard
//   noOvershoot           | holds   | bugNoSettle
//
// The quirk can change while the bridge runs (`displayChange`: the window
// moves to another display). Without the attempt cap, a quirk that keeps
// changing keeps the correction going forever (bugNoCap).
//
// noOvershoot excludes traces with a display change since the last resize():
// a correction made for the old quirk is wrong for the new one until fresh
// frames show it (a small new mismatch is corrected again, a large one undoes
// the correction). It does not exclude anything else: bugNoSettle shows the
// #189 trace (a 1-2 px resize() mis-corrected by an in-flight frame of the
// old size), which the settle frames rule out.
//
// Holds (expect "[ok] No violation found"):
//   for inv in attemptsBounded driftBounded clampLeftAlone noSetSizeAfterDispose noOvershoot; do
//     pnpm exec quint run specs/texture_bridge_size_correction.qnt --main=correct \
//       --invariant=$inv --max-steps=20 --max-samples=30000 --seed=1; done
//   pnpm exec quint test specs/texture_bridge_size_correction.qnt --main=correct
//
// Violated (expect "[violation] Found an issue"):
//   pnpm exec quint test specs/texture_bridge_size_correction.qnt --main=bugNoCap --match=attemptsCappedTest
//     (random runs rarely reach four corrections between SKIP_FRAMES paints;
//     the run test drives them directly)
//   pnpm exec quint run specs/texture_bridge_size_correction.qnt --main=bugNoClampGuard --invariant=driftBounded --max-steps=20 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_bridge_size_correction.qnt --main=bugNoClampGuard --invariant=clampLeftAlone --max-steps=20 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_bridge_size_correction.qnt --main=bugNoDisposeGuard --invariant=noSetSizeAfterDispose --max-steps=20 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_bridge_size_correction.qnt --main=bugNoSettle --invariant=noOvershoot --max-steps=20 --max-samples=30000 --seed=1
module texture_bridge_size_correction {
  // Paints skipped after every setSize the bridge makes (SETTLE_FRAMES).
  const SKIP_FRAMES: int
  // Stop after MAX_ATTEMPTS corrections per requested size.
  const CAP_ATTEMPTS: bool
  // Paints after dispose() do nothing (handlePaint returns early).
  const DISPOSE_GUARD: bool
  // A mismatch larger than MAX_DELTA is a clamp: go back to `requested`.
  const CLAMP_GUARD: bool

  pure val MAX_DELTA = 2
  pure val MAX_ATTEMPTS = 3
  // Most frames in flight at once (environment assumption).
  pure val IN_FLIGHT = 3
  pure val NONE = -1

  type State = {
    disposed: bool,
    requested: int, // options.width
    windowSize: int, // the size last passed to setSize
    quirk: int, // what the platform adds to the window size
    clamp: int, // largest frame the display allows
    pending: List[int], // frames painted before the last setSize, oldest first
    settle: int,
    attempts: int,
    displayChanged: bool, // see noOvershoot
    windowSizeAtDispose: int, // windowSize when dispose() ran, or NONE
  }

  var s: State

  pure def abs(x: int): int = if (x < 0) -x else x
  pure def min(a: int, b: int): int = if (a < b) a else b
  pure def max(a: int, b: int): int = if (a > b) a else b
  pure def render(st: State, w: int): int = min(w + st.quirk, st.clamp)

  // The window is set to `w`: up to IN_FLIGHT frames of the old size may
  // still arrive, and the bridge starts skipping SKIP_FRAMES paints.
  pure def setWindow(st: State, w: int, inFlight: int): State = {
    val old = render(st, st.windowSize)
    val queued = range(0, inFlight).foldl(st.pending, (acc, _i) => acc.append(old))
    val n = queued.length()
    val kept = if (n > IN_FLIGHT) queued.slice(n - IN_FLIGHT, n) else queued
    { ...st, windowSize: w, pending: kept, settle: SKIP_FRAMES }
  }

  action init = all {
    nondet quirk = Set(-1, 0, 1, 2, 3).oneOf()
    nondet clamp = Set(8, 100).oneOf()
    nondet requested = Set(10, 11, 20).oneOf()
    s' = {
      disposed: false,
      requested: requested,
      windowSize: requested,
      quirk: quirk,
      clamp: clamp,
      pending: [],
      settle: 0,
      attempts: 0,
      displayChanged: false,
      windowSizeAtDispose: NONE,
    },
  }

  // stepSizeCorrection(coded), behind handlePaint's dispose guard.
  pure def correct(st: State, coded: int, inFlight: int): State =
    if (DISPOSE_GUARD and st.disposed) st
    else if (st.settle > 0) { ...st, settle: st.settle - 1 }
    else {
      val d = coded - st.requested
      val target =
        if (CLAMP_GUARD and abs(d) > MAX_DELTA) st.requested else max(1, st.windowSize - d)
      if (d == 0 or target == st.windowSize) st
      else if (CAP_ATTEMPTS and st.attempts >= MAX_ATTEMPTS) st
      else setWindow({ ...st, attempts: st.attempts + 1 }, target, inFlight)
    }

  // A frame of the current window size: every older frame has arrived.
  action paintFresh = all {
    s.pending.length() == 0,
    nondet inFlight = 0.to(IN_FLIGHT).oneOf()
    s' = correct(s, render(s, s.windowSize), inFlight),
  }

  // The oldest frame painted before the last setSize.
  action paintStale = all {
    s.pending.length() > 0,
    nondet inFlight = 0.to(IN_FLIGHT).oneOf()
    s' = correct({ ...s, pending: s.pending.tail() }, s.pending.head(), inFlight),
  }

  // resize(n)
  action resize = all {
    not(s.disposed),
    nondet n = Set(10, 11, 20).oneOf()
    nondet inFlight = 0.to(IN_FLIGHT).oneOf()
    s' = { ...setWindow(s, n, inFlight), requested: n, attempts: 0, displayChanged: false },
  }

  // The window moves to a display with another scale: the quirk changes.
  action displayChange = all {
    nondet quirk = Set(-1, 0, 1, 2).oneOf()
    s' = { ...s, quirk: quirk, displayChanged: true },
  }

  action dispose = all {
    not(s.disposed),
    s' = { ...s, disposed: true, windowSizeAtDispose: s.windowSize },
  }

  action step = any { paintFresh, paintStale, resize, displayChange, dispose }

  // ---- invariants ----

  val attemptsBounded: bool = s.attempts <= MAX_ATTEMPTS

  // The window never wanders more than a few pixels from the requested size.
  val driftBounded: bool = abs(s.windowSize - s.requested) <= MAX_ATTEMPTS * MAX_DELTA

  // A real clamp (frames far smaller than requested) is never "corrected".
  val clampLeftAlone: bool =
    (s.clamp + MAX_DELTA < s.requested and s.quirk <= MAX_DELTA) implies s.windowSize == s.requested

  // The window is never set after dispose().
  val noSetSizeAfterDispose: bool = s.disposed implies s.windowSize == s.windowSizeAtDispose

  // Correcting never leaves frames farther from the request than not
  // correcting would, and never pushes them past it to the other side.
  pure def noWorse(st: State): bool = {
    val corrected = render(st, st.windowSize) - st.requested
    val uncorrected = render(st, st.requested) - st.requested
    abs(corrected) <= abs(uncorrected) and corrected * uncorrected >= 0
  }

  val noOvershoot: bool = s.displayChanged or noWorse(s)

  // ---- tests ----

  // The #111 case: +1 px, frames in flight, then the fix lands.
  run convergesPastStaleFramesTest =
    init
      .then(all {
        s' = { ...s, quirk: 1, clamp: 100, requested: 20, windowSize: 20 },
      })
      .then(all { s' = correct(s, render(s, s.windowSize), IN_FLIGHT) })
      .then(paintStale)
      .then(paintStale)
      .then(paintStale)
      .then(paintFresh)
      .expect(render(s, s.windowSize) == s.requested and s.attempts == 1)

  // A display change before each correction: the quirk keeps moving, and
  // only the attempt cap stops the corrections (fails in bugNoCap).
  action paintAndSettle = all {
    s' = range(0, SKIP_FRAMES + 1).foldl(s, (st, _i) => correct(st, render(st, st.windowSize), 0)),
  }
  pure def withQuirk(st: State, q: int): State = { ...st, quirk: q }
  run attemptsCappedTest =
    init
      .then(all { s' = { ...s, quirk: 1, clamp: 100, requested: 20, windowSize: 20 } })
      .then(paintAndSettle)
      .then(all { s' = withQuirk(s, 2) })
      .then(paintAndSettle)
      .then(all { s' = withQuirk(s, -1) })
      .then(paintAndSettle)
      .then(all { s' = withQuirk(s, 1) })
      .then(paintAndSettle)
      .expect(s.attempts <= MAX_ATTEMPTS)

  // The #189 case: a 1 px resize() before any frame of the old size arrived.
  run onePxResizeIgnoresOldFramesTest =
    init
      .then(all {
        s' = { ...s, quirk: 0, clamp: 100, requested: 11, windowSize: 11 },
      })
      .then(all {
        s' = { ...setWindow(s, 10, 1), requested: 10, attempts: 0 },
      })
      .then(paintStale)
      .then(paintFresh)
      .expect(s.windowSize == 10 and s.attempts == 0)
}

module correct {
  import texture_bridge_size_correction(SKIP_FRAMES = 3, CAP_ATTEMPTS = true, DISPOSE_GUARD = true, CLAMP_GUARD = true).*
}

module bugNoCap {
  import texture_bridge_size_correction(SKIP_FRAMES = 3, CAP_ATTEMPTS = false, DISPOSE_GUARD = true, CLAMP_GUARD = true).*
}

module bugNoSettle {
  import texture_bridge_size_correction(SKIP_FRAMES = 0, CAP_ATTEMPTS = true, DISPOSE_GUARD = true, CLAMP_GUARD = true).*
}

module bugNoDisposeGuard {
  import texture_bridge_size_correction(SKIP_FRAMES = 3, CAP_ATTEMPTS = true, DISPOSE_GUARD = false, CLAMP_GUARD = true).*
}

module bugNoClampGuard {
  import texture_bridge_size_correction(SKIP_FRAMES = 3, CAP_ATTEMPTS = true, DISPOSE_GUARD = true, CLAMP_GUARD = false).*
}
