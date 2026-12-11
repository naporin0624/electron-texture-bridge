// Model of the codedSize correction in packages/renderer/src/bridge.ts
// (TextureBridgeImpl.correctFrameSize, frame-size-correction.ts, #111), one axis only: width and height
// are corrected independently by the same rule.
//
// Environment (Windows, fractional display scaling): the offscreen window
// paints frames of `render(windowSize)` pixels, which can be off by a small
// quirk (1921 for 1920 at 150%), or clamped to the display (the #102 case:
// 1080 for 1920). Frames arrive in order, but frames painted before a setSize
// can still arrive after it (`inflight`), for ~40 ms.
//
// Rule under test (unit-scale only, where DIP == px):
//   paint(coded):
//     disposed                     -> nothing
//     coded == staleCoded          -> nothing (frame painted before our setSize)
//     d = coded - requested
//     target = |d| > MAX_DELTA ? requested      (a real clamp: undo our own
//                                                correction, never chase it)
//                              : max(1, windowSize - d)
//     d == 0 or target == windowSize -> nothing
//     attempts >= MAX_ATTEMPTS     -> nothing
//     else setSize(target), attempts += 1, staleCoded = coded
//   resize(n): setSize(n), attempts = 0, staleCoded = lastCoded
//
//   invariant             | correct | bug module
//   ----------------------+---------+----------------
//   attemptsBounded       | holds   | bugNoCap
//   driftBounded          | holds   | -
//   clampLeftAlone        | holds   | -
//   noSetSizeAfterDispose | holds   | bugNoDisposeGuard
//   noOvershoot           | holds   | bugNoStaleSkip
//
// The quirk can change while the bridge runs (`displayChange`: the window
// moves to another display). Without the attempt cap, a quirk that keeps
// changing keeps the correction going forever (bugNoCap).
//
// noOvershoot excludes traces with a display change since the last resize():
// a correction made for the old quirk is wrong for the new one until fresh
// frames show it (a small new mismatch is corrected again, a large one undoes
// the correction).
//
// noOvershoot also excludes `raced` traces: a resize() to a size within
// 2 * MAX_DELTA of the previous one. Frames of the previous size that are
// still in flight, and that no paint has shown yet, then look like a small
// mismatch of the new size and can trigger one wrong correction. Later fresh
// frames undo it (attempts permitting), driftBounded still caps it, and the
// next resize() resets it. The bridge cannot tell such a frame from a fresh
// one: a paint event does not say which window size it was painted for.
//
// Holds (expect "[ok] No violation found"):
//   for inv in attemptsBounded driftBounded clampLeftAlone noSetSizeAfterDispose noOvershoot; do
//     pnpm exec quint run specs/texture_bridge_size_correction.qnt --main=correct \
//       --invariant=$inv --max-steps=12 --max-samples=30000 --seed=1; done
//   pnpm exec quint test specs/texture_bridge_size_correction.qnt --main=correct
//
// Violated (expect "[violation] Found an issue"):
//   pnpm exec quint run specs/texture_bridge_size_correction.qnt --main=bugNoCap --invariant=attemptsBounded --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_bridge_size_correction.qnt --main=bugNoDisposeGuard --invariant=noSetSizeAfterDispose --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/texture_bridge_size_correction.qnt --main=bugNoStaleSkip --invariant=noOvershoot --max-steps=12 --max-samples=30000 --seed=1
module texture_bridge_size_correction {
  // Skip frames whose size equals the one that triggered the last setSize.
  const SKIP_STALE: bool
  // Stop after MAX_ATTEMPTS corrections per requested size.
  const CAP_ATTEMPTS: bool
  // Paints after dispose() do nothing (handlePaint returns early).
  const DISPOSE_GUARD: bool

  pure val MAX_DELTA = 2
  pure val MAX_ATTEMPTS = 3
  pure val NONE = -1

  type State = {
    disposed: bool,
    requested: int, // options.width
    windowSize: int, // the size last passed to setSize
    quirk: int, // what the platform adds to the window size
    clamp: int, // largest frame the display allows
    inflight: int, // a frame size painted before the last setSize, or NONE
    lastCoded: int, // codedSize of the last paint, or NONE
    staleCoded: int, // codedSize to skip, or NONE
    attempts: int,
    raced: bool, // see noOvershoot
    displayChanged: bool, // see noOvershoot
    windowSizeAtDispose: int, // windowSize when dispose() ran, or NONE
  }

  var s: State

  pure def abs(x: int): int = if (x < 0) -x else x
  pure def min(a: int, b: int): int = if (a < b) a else b
  pure def max(a: int, b: int): int = if (a > b) a else b
  pure def render(st: State, w: int): int = min(w + st.quirk, st.clamp)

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
      inflight: NONE,
      lastCoded: NONE,
      staleCoded: NONE,
      attempts: 0,
      raced: false,
      displayChanged: false,
      windowSizeAtDispose: NONE,
    },
  }

  // correctFrameSize(coded)
  pure def correct(st: State, coded: int): State =
    if (DISPOSE_GUARD and st.disposed) st
    else if (SKIP_STALE and coded == st.staleCoded) { ...st, lastCoded: coded }
    else {
      val d = coded - st.requested
      val seen = { ...st, lastCoded: coded, staleCoded: NONE }
      val target = if (abs(d) > MAX_DELTA) st.requested else max(1, st.windowSize - d)
      if (d == 0 or target == st.windowSize) seen
      else if (CAP_ATTEMPTS and st.attempts >= MAX_ATTEMPTS) seen
      else {
        ...seen,
        windowSize: target,
        attempts: st.attempts + 1,
        staleCoded: coded,
        inflight: render(st, st.windowSize),
      }
    }

  // A frame of the current window size; older frames can no longer arrive.
  action paintFresh = all {
    val coded = render(s, s.windowSize)
    s' = correct({ ...s, inflight: NONE }, coded),
  }

  // A frame painted before the last setSize.
  action paintStale = all {
    s.inflight != NONE,
    s' = correct(s, s.inflight),
  }

  // resize(n)
  action resize = all {
    not(s.disposed),
    nondet n = Set(10, 11, 20).oneOf()
    s' = {
      ...s,
      requested: n,
      windowSize: n,
      attempts: 0,
      inflight: render(s, s.windowSize),
      staleCoded: s.lastCoded,
      raced: s.raced or abs(n - s.requested) <= 2 * MAX_DELTA,
      displayChanged: false,
    },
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

  val noOvershoot: bool = s.raced or s.displayChanged or noWorse(s)

  // ---- tests ----

  // The #111 case: +1 px, one stale frame in flight, then the fix lands.
  run convergesPastStaleFrameTest =
    init
      .then(all {
        s' = { ...s, quirk: 1, clamp: 100, requested: 20, windowSize: 20 },
      })
      .then(paintFresh)
      .then(paintStale)
      .then(paintFresh)
      .then(paintFresh)
      .expect(render(s, s.windowSize) == s.requested and s.attempts == 1)
}

module correct {
  import texture_bridge_size_correction(SKIP_STALE = true, CAP_ATTEMPTS = true, DISPOSE_GUARD = true).*
}

module bugNoCap {
  import texture_bridge_size_correction(SKIP_STALE = true, CAP_ATTEMPTS = false, DISPOSE_GUARD = true).*
}

module bugNoStaleSkip {
  import texture_bridge_size_correction(SKIP_STALE = false, CAP_ATTEMPTS = true, DISPOSE_GUARD = true).*
}

module bugNoDisposeGuard {
  import texture_bridge_size_correction(SKIP_STALE = true, CAP_ATTEMPTS = true, DISPOSE_GUARD = false).*
}
