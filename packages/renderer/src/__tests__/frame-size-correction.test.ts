import { describe, expect, it } from "vitest";
import {
  MAX_CORRECTION_ATTEMPTS,
  MAX_CORRECTION_DELTA,
  startSizeCorrection,
  stepSizeCorrection,
  type Size,
  type SizeCorrectionState,
} from "../frame-size-correction";

const HD: Size = { width: 1920, height: 1080 };
const size = (width: number, height: number): Size => ({ width, height });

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
  });

  it("grows the window when frames come out smaller, per axis", () => {
    const step = stepSizeCorrection(startSizeCorrection(HD), size(1919, 1080));
    expect(step.setSize).toEqual(size(1921, 1080));
  });

  it("does nothing for an exact frame", () => {
    const step = stepSizeCorrection(startSizeCorrection(HD), HD);
    expect(step.setSize).toBeNull();
    expect(step.state.attempts).toBe(0);
    expect(step.state.lastCoded).toEqual(HD);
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
    const corrected = stepSizeCorrection(startSizeCorrection(HD), size(1921, 1081)).state;
    const step = stepSizeCorrection(corrected, size(1000, 1000));
    expect(step.setSize).toEqual(HD);
  });

  it("skips frames painted before its setSize, then converges on the fresh one", () => {
    const { state, sets } = run(startSizeCorrection(HD), [
      size(1921, 1081),
      size(1921, 1081), // still in flight from the old window size
      size(1921, 1081),
      HD, // the corrected window
      HD,
    ]);
    expect(sets).toEqual([size(1919, 1079)]);
    expect(state.windowSize).toEqual(size(1919, 1079));
    expect(state.attempts).toBe(1);
    expect(state.staleCoded).toBeNull();
  });

  it("corrects again when the first correction was not enough", () => {
    const { sets } = run(startSizeCorrection(HD), [size(1922, 1080), size(1921, 1080)]);
    expect(sets).toEqual([size(1918, 1080), size(1917, 1080)]);
  });

  it(`stops after ${MAX_CORRECTION_ATTEMPTS} corrections per requested size`, () => {
    const { sets, state } = run(startSizeCorrection(HD), [
      size(1921, 1080),
      size(1922, 1080),
      size(1921, 1080),
      size(1922, 1080),
      size(1921, 1080),
    ]);
    expect(sets).toHaveLength(MAX_CORRECTION_ATTEMPTS);
    expect(state.attempts).toBe(MAX_CORRECTION_ATTEMPTS);
  });

  it("still records the last frame once the budget is spent", () => {
    const spent: SizeCorrectionState = {
      ...startSizeCorrection(HD),
      attempts: MAX_CORRECTION_ATTEMPTS,
    };
    const step = stepSizeCorrection(spent, size(1921, 1080));
    expect(step.setSize).toBeNull();
    expect(step.state.lastCoded).toEqual(size(1921, 1080));
  });

  it("only skips a frame whose width and height both match the stale size", () => {
    const state: SizeCorrectionState = { ...startSizeCorrection(HD), staleCoded: size(1921, 1081) };
    expect(stepSizeCorrection(state, size(1921, 1080)).setSize).toEqual(size(1919, 1080));
    expect(stepSizeCorrection(state, size(1920, 1081)).setSize).toEqual(size(1920, 1079));
    const skipped = stepSizeCorrection(state, size(1921, 1081));
    expect(skipped.setSize).toBeNull();
    expect(skipped.state.staleCoded).toEqual(size(1921, 1081));
    expect(skipped.state.lastCoded).toEqual(size(1921, 1081));
  });
});

describe("startSizeCorrection", () => {
  it("starts at the requested size with a full budget", () => {
    expect(startSizeCorrection(HD)).toEqual({
      requested: HD,
      windowSize: HD,
      staleCoded: null,
      lastCoded: null,
      attempts: 0,
    });
  });

  it("treats the last seen frame size as stale after a resize", () => {
    const state = startSizeCorrection(size(1280, 720), HD);
    expect(state.staleCoded).toEqual(HD);
    expect(state.lastCoded).toEqual(HD);
  });
});
