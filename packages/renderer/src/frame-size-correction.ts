/**
 * Correction of the offscreen window size from the size of the frames it
 * paints (#111). On Windows at fractional display scaling, a window asked for
 * 1920x1080 with `deviceScaleFactor: 1` paints 1921x1081 frames; setting the
 * window one pixel smaller makes the frames exact.
 *
 * Spec: specs/texture_bridge_size_correction.qnt (one axis; both axes follow
 * the same rule independently).
 */

export type Size = {
  readonly width: number;
  readonly height: number;
};

/** Largest per-axis mismatch treated as a rounding quirk rather than a clamp. */
export const MAX_CORRECTION_DELTA = 2;

/** Corrections allowed per requested size; `resize()` starts a new budget. */
export const MAX_CORRECTION_ATTEMPTS = 3;

/**
 * Paints skipped after every setSize the bridge makes: frames painted for
 * the previous window size can still arrive, and a paint event does not say
 * which size it was painted for (#189). Assumes no more than this many
 * frames are in flight; the reporter saw the size settle in about 40 ms.
 */
export const SETTLE_FRAMES = 3;

export type SizeCorrectionState = {
  /** The pixel size the caller asked for. */
  readonly requested: Size;
  /** The size last passed to the window (constructor, resize or correction). */
  readonly windowSize: Size;
  /** Paints still to skip after the last setSize (see SETTLE_FRAMES). */
  readonly settle: number;
  readonly attempts: number;
};

export type SizeCorrectionStep = {
  readonly state: SizeCorrectionState;
  /** Window size to set, or `null` to leave the window alone. */
  readonly setSize: Size | null;
};

const sameSize = (a: Size, b: Size): boolean => a.width === b.width && a.height === b.height;

/**
 * Window size along one axis for a frame `coded` px long: shrink or grow the
 * window by the mismatch, or, when the mismatch is too large to be a rounding
 * quirk (the window is clamped to the display, #102), go back to the
 * requested size instead of chasing it. Never below 1 px.
 */
const correctAxis = (requested: number, windowSize: number, coded: number): number => {
  const delta = coded - requested;
  if (Math.abs(delta) > MAX_CORRECTION_DELTA) return requested;
  // A 1 or 2 px request must never shrink the window to 0 px or less.
  return Math.max(1, windowSize - delta);
};

/**
 * A fresh state for a window that was just set to `requested`. `settle` is
 * 0 for a new window (nothing painted before it) and SETTLE_FRAMES after a
 * resize (frames of the old size may still be in flight).
 */
export const startSizeCorrection = (requested: Size, settle = 0): SizeCorrectionState => ({
  requested,
  windowSize: requested,
  settle,
  attempts: 0,
});

/** Decide what one paint of `coded` px does to the window. */
export const stepSizeCorrection = (state: SizeCorrectionState, coded: Size): SizeCorrectionStep => {
  if (state.settle > 0) {
    return { state: { ...state, settle: state.settle - 1 }, setSize: null };
  }
  const target: Size = {
    width: correctAxis(state.requested.width, state.windowSize.width, coded.width),
    height: correctAxis(state.requested.height, state.windowSize.height, coded.height),
  };
  if (sameSize(target, state.windowSize) || state.attempts >= MAX_CORRECTION_ATTEMPTS) {
    return { state, setSize: null };
  }
  return {
    state: { ...state, windowSize: target, settle: SETTLE_FRAMES, attempts: state.attempts + 1 },
    setSize: target,
  };
};
