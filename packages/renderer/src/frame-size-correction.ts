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

export type SizeCorrectionState = {
  /** The pixel size the caller asked for. */
  readonly requested: Size;
  /** The size last passed to the window (constructor, resize or correction). */
  readonly windowSize: Size;
  /** Frames of exactly this size were painted before our last setSize: skip them. */
  readonly staleCoded: Size | null;
  /** codedSize of the last paint. */
  readonly lastCoded: Size | null;
  readonly attempts: number;
};

export type SizeCorrectionStep = {
  readonly state: SizeCorrectionState;
  /** Window size to set, or `null` to leave the window alone. */
  readonly setSize: Size | null;
};

const sameSize = (a: Size | null, b: Size): boolean =>
  a !== null && a.width === b.width && a.height === b.height;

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

/** A fresh state for a window that was just set to `requested`. */
export const startSizeCorrection = (
  requested: Size,
  lastCoded: Size | null = null,
): SizeCorrectionState => ({
  requested,
  windowSize: requested,
  // Frames still in flight from before this size look like the last seen one.
  staleCoded: lastCoded,
  lastCoded,
  attempts: 0,
});

/** Decide what one paint of `coded` px does to the window. */
export const stepSizeCorrection = (state: SizeCorrectionState, coded: Size): SizeCorrectionStep => {
  if (sameSize(state.staleCoded, coded)) {
    return { state: { ...state, lastCoded: coded }, setSize: null };
  }
  const seen: SizeCorrectionState = { ...state, lastCoded: coded, staleCoded: null };
  const target: Size = {
    width: correctAxis(state.requested.width, state.windowSize.width, coded.width),
    height: correctAxis(state.requested.height, state.windowSize.height, coded.height),
  };
  if (sameSize(target, state.windowSize) || state.attempts >= MAX_CORRECTION_ATTEMPTS) {
    return { state: seen, setSize: null };
  }
  return {
    state: { ...seen, windowSize: target, staleCoded: coded, attempts: state.attempts + 1 },
    setSize: target,
  };
};
