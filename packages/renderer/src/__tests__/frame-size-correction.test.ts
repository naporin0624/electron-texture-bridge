import { describe, expect, it } from "vitest";
import {
  MAX_CORRECTION_ATTEMPTS,
  MAX_CORRECTION_DELTA,
  SETTLE_FRAMES,
  startSizeCorrection,
  stepSizeCorrection,
  type Size,
  type SizeCorrectionState,
} from "../frame-size-correction";

const HD: Size = { width: 1920, height: 1080 };
const size = (width: number, height: number): Size => ({ width, height });

/** `count` copies of a frame size. */
const frames = (count: number, coded: Size): Size[] => Array.from({ length: count }, () => coded);

/** Feed paints in order; collect every setSize the steps ask for. */
const run = (
  state: SizeCorrectionState,
  paints: readonly Size[],
): { state: SizeCorrectionState; sets: Size[] } =>
  paints.reduce<{ state: SizeCorrectionState; sets: Size[] }>(
    (acc, coded) => {
      const step = stepSizeCorrection(acc.state, coded);
      return { state: step.state, sets: step.setSize ? [...acc.sets, step.setSize] : acc.sets };
    },
    { state, sets: [] },
  );

describe("stepSizeCorrection", () => {
  it("shrinks the window by the mismatch (the #111 case: 1921x1081 for 1920x1080)", () => {
    const step = stepSizeCorrection(startSizeCorrection(HD), size(1921, 1081));
    expect(step.setSize).toEqual(size(1919, 1079));
    expect(step.state.windowSize).toEqual(size(1919, 1079));
    expect(step.state.attempts).toBe(1);
    expect(step.state.settle).toBe(SETTLE_FRAMES);
  });

  it("grows the window when frames come out smaller, per axis", () => {
    const step = stepSizeCorrection(startSizeCorrection(HD), size(1919, 1080));
    expect(step.setSize).toEqual(size(1921, 1080));
  });

  it("does nothing for an exact frame", () => {
    const step = stepSizeCorrection(startSizeCorrection(HD), HD);
    expect(step.setSize).toBeNull();
    expect(step.state).toEqual(startSizeCorrection(HD));
  });

  it(`corrects a mismatch of exactly ${MAX_CORRECTION_DELTA} px`, () => {
    const step = stepSizeCorrection(
      startSizeCorrection(HD),
      size(1920 + MAX_CORRECTION_DELTA, 1080),
    );
    expect(step.setSize).toEqual(size(1920 - MAX_CORRECTION_DELTA, 1080));
  });

  it("never shrinks a 1 or 2 px request to 0 px or less", () => {
    const tiny = stepSizeCorrection(startSizeCorrection(size(1, 2)), size(3, 4));
    expect(tiny.setSize).toEqual(size(1, 1));
  });

  it("leaves a clamped window alone (the #102 case: 1080x1080 for 1920x1080)", () => {
    const step = stepSizeCorrection(startSizeCorrection(HD), size(1080, 1080));
    expect(step.setSize).toBeNull();
    expect(step.state.windowSize).toEqual(HD);
  });

  it("treats each axis on its own: a clamped width does not stop a height correction", () => {
    const step = stepSizeCorrection(startSizeCorrection(HD), size(1080, 1081));
    expect(step.setSize).toEqual(size(1920, 1079));
  });

  it("undoes its own correction when a later frame shows a large mismatch", () => {
    const { sets } = run(startSizeCorrection(HD), [
      size(1921, 1081),
      ...frames(SETTLE_FRAMES, size(1921, 1081)),
      size(1000, 1000),
    ]);
    expect(sets).toEqual([size(1919, 1079), HD]);
  });

  it(`skips the ${SETTLE_FRAMES} paints after its setSize, then converges on a fresh one`, () => {
    const { state, sets } = run(startSizeCorrection(HD), [
      size(1921, 1081),
      ...frames(SETTLE_FRAMES, size(1921, 1081)), // still in flight from the old window size
      HD, // the corrected window
      HD,
    ]);
    expect(sets).toEqual([size(1919, 1079)]);
    expect(state.windowSize).toEqual(size(1919, 1079));
    expect(state.attempts).toBe(1);
    expect(state.settle).toBe(0);
  });

  it("acts on the first paint after the settle frames", () => {
    const { sets } = run(startSizeCorrection(HD, SETTLE_FRAMES), [
      ...frames(SETTLE_FRAMES, size(1921, 1081)),
      size(1921, 1081),
    ]);
    expect(sets).toEqual([size(1919, 1079)]);
  });

  it("corrects again when the first correction was not enough", () => {
    const { sets } = run(startSizeCorrection(HD), [
      size(1922, 1080),
      ...frames(SETTLE_FRAMES, size(1922, 1080)),
      size(1921, 1080),
    ]);
    expect(sets).toEqual([size(1918, 1080), size(1917, 1080)]);
  });

  it(`stops after ${MAX_CORRECTION_ATTEMPTS} corrections per requested size`, () => {
    const cycle = [size(1921, 1080), ...frames(SETTLE_FRAMES, HD)];
    const { sets, state } = run(startSizeCorrection(HD), [...cycle, ...cycle, ...cycle, ...cycle]);
    expect(sets).toHaveLength(MAX_CORRECTION_ATTEMPTS);
    expect(state.attempts).toBe(MAX_CORRECTION_ATTEMPTS);
  });

  // #189 (specs/texture_bridge_size_correction.qnt, noOvershoot): a 1 px
  // resize before any paint of the old size was seen. The in-flight frame of
  // the old size must not be taken for a 1 px mismatch of the new one.
  it("does not mistake an in-flight frame of the old size for a mismatch after a 1px resize (#189)", () => {
    const resized = startSizeCorrection(size(1919, 1080), SETTLE_FRAMES);
    const { sets } = run(resized, [size(1920, 1080), size(1919, 1080), size(1919, 1080)]);
    expect(sets).toEqual([]);
  });
});

describe("startSizeCorrection", () => {
  it("starts at the requested size with a full budget and nothing to skip", () => {
    expect(startSizeCorrection(HD)).toEqual({
      requested: HD,
      windowSize: HD,
      settle: 0,
      attempts: 0,
    });
  });

  it("skips the given number of paints", () => {
    expect(startSizeCorrection(HD, SETTLE_FRAMES).settle).toBe(SETTLE_FRAMES);
  });
});
