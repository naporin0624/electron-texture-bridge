import { describe, expect, it } from "vitest";

import {
  appendStatusLog,
  expectedPreviewSize,
  fitPreviewSize,
  parseSize,
  PATTERN_PROBES,
  PATTERN_RECTS,
  pickMipSize,
  probeFrame,
  rectToPixels,
  expectedPreviewSizes,
  latestStatus,
  sameSize,
} from "./preview-check";

import type { RGB, RGBAFrame, Size } from "./preview-check";
import { isPreviewCheckMessage, toSize } from "./preview-check-ipc";

const range = (start: number, end: number): readonly number[] =>
  Array.from({ length: Math.max(0, end - start) }, (_, i) => start + i);

/** Every pixel of a `size` frame, row by row. */
const pixels = (size: Size): ReadonlyArray<readonly [x: number, y: number]> =>
  range(0, size.height).flatMap((y) => range(0, size.width).map((x) => [x, y] as const));

/** Paints the pattern into an RGBA frame, like the source page does. */
const paintPattern = (size: Size): RGBAFrame => {
  const data = new Uint8ClampedArray(size.width * size.height * 4);
  for (const rect of PATTERN_RECTS) {
    const px = rectToPixels(rect, size);
    for (const [x, y] of pixels({ width: px.width, height: px.height })) {
      data.set([...rect.color, 255], ((px.y + y) * size.width + px.x + x) * 4);
    }
  }
  return { ...size, data };
};

const mapPixels = (
  frame: RGBAFrame,
  map: (x: number, y: number) => readonly [number, number],
): RGBAFrame => {
  const data = new Uint8ClampedArray(frame.data.length);
  for (const [x, y] of pixels(frame)) {
    const [sx, sy] = map(x, y);
    const from = (sy * frame.width + sx) * 4;
    data.set(frame.data.subarray(from, from + 4), (y * frame.width + x) * 4);
  }
  return { ...frame, data };
};

const swapRedBlue = (frame: RGBAFrame): RGBAFrame => {
  const data = new Uint8ClampedArray(frame.data);
  for (const i of range(0, data.length / 4).map((p) => p * 4)) {
    data[i] = frame.data[i + 2] ?? 0;
    data[i + 2] = frame.data[i] ?? 0;
  }
  return { ...frame, data };
};

const failures = (frame: RGBAFrame): readonly string[] =>
  probeFrame(frame, PATTERN_PROBES, 40)
    .filter((result) => !result.ok)
    .map((result) => result.name);

describe("probeFrame", () => {
  it("passes every probe on a correct frame, also at thumbnail sizes", () => {
    for (const size of [
      { width: 1280, height: 720 },
      { width: 160, height: 90 },
      { width: 80, height: 45 },
    ]) {
      expect(failures(paintPattern(size))).toEqual([]);
    }
  });

  it("fails exactly the red, blue and bottom-left corner probes on a BGRA swap", () => {
    expect(failures(swapRedBlue(paintPattern({ width: 320, height: 180 })))).toEqual([
      "top-left quadrant is red",
      "bottom-left quadrant is blue",
      "no marker in the bottom-left corner",
    ]);
  });

  it("fails every probe on a vertical flip", () => {
    const frame = paintPattern({ width: 320, height: 180 });
    const flipped = mapPixels(frame, (x, y) => [x, frame.height - 1 - y]);
    expect(failures(flipped)).toEqual(PATTERN_PROBES.map((probe) => probe.name));
  });

  it("fails every probe on a horizontal mirror", () => {
    const frame = paintPattern({ width: 320, height: 180 });
    const mirrored = mapPixels(frame, (x, y) => [frame.width - 1 - x, y]);
    expect(failures(mirrored)).toEqual(PATTERN_PROBES.map((probe) => probe.name));
  });

  it("fails every probe on a 180° rotation", () => {
    const frame = paintPattern({ width: 320, height: 180 });
    const rotated = mapPixels(frame, (x, y) => [frame.width - 1 - x, frame.height - 1 - y]);
    expect(failures(rotated)).toEqual(PATTERN_PROBES.map((probe) => probe.name));
  });

  it("reports the color it read and allows the tolerance per channel", () => {
    const frame: RGBAFrame = {
      width: 1,
      height: 1,
      data: new Uint8ClampedArray([230, 20, 0, 255]),
    };
    const probe = { name: "red", x: 0.5, y: 0.5, expected: [255, 0, 0] satisfies RGB };
    expect(probeFrame(frame, [probe], 25)).toEqual([
      { name: "red", expected: [255, 0, 0], actual: [230, 20, 0], ok: true },
    ]);
    expect(probeFrame(frame, [probe], 24)[0]?.ok).toBe(false);
  });

  it("clamps probes at the right and bottom edges", () => {
    const frame: RGBAFrame = {
      width: 2,
      height: 1,
      data: new Uint8ClampedArray([0, 0, 0, 255, 9, 8, 7, 255]),
    };
    expect(
      probeFrame(frame, [{ name: "edge", x: 1, y: 1, expected: [9, 8, 7] }], 0)[0]?.actual,
    ).toEqual([9, 8, 7]);
  });
});

describe("rectToPixels", () => {
  it("tiles the quadrants without gaps on odd sizes", () => {
    const size = { width: 721, height: 403 };
    const [topLeft, topRight, bottomLeft] = PATTERN_RECTS.map((rect) => rectToPixels(rect, size));
    expect(topLeft).toEqual({ x: 0, y: 0, width: 361, height: 202 });
    expect(topRight).toEqual({ x: 361, y: 0, width: 360, height: 202 });
    expect(bottomLeft).toEqual({ x: 0, y: 202, width: 361, height: 201 });
  });
});

// Same vectors as the native tests in packages/native/src/win/mod.rs.
describe("fitPreviewSize", () => {
  it("keeps the aspect ratio and never upscales", () => {
    expect(fitPreviewSize({ width: 1920, height: 1080 }, { width: 384, height: 216 })).toEqual({
      width: 384,
      height: 216,
    });
    expect(fitPreviewSize({ width: 1080, height: 1920 }, { width: 384, height: 216 })).toEqual({
      width: 122,
      height: 216,
    });
    expect(fitPreviewSize({ width: 320, height: 180 }, { width: 384, height: 216 })).toEqual({
      width: 320,
      height: 180,
    });
    expect(fitPreviewSize({ width: 0, height: 1080 }, { width: 384, height: 216 })).toEqual({
      width: 0,
      height: 0,
    });
  });

  it("never returns a zero side for a very thin source", () => {
    expect(fitPreviewSize({ width: 4000, height: 1 }, { width: 100, height: 100 })).toEqual({
      width: 100,
      height: 1,
    });
    expect(fitPreviewSize({ width: 1, height: 4000 }, { width: 100, height: 100 })).toEqual({
      width: 1,
      height: 100,
    });
  });
});

describe("pickMipSize", () => {
  it("chooses the smallest level covering the bounds", () => {
    const source = { width: 1920, height: 1080 };
    expect(pickMipSize(source, { width: 384, height: 216 })).toEqual({ width: 480, height: 270 });
    expect(pickMipSize(source, { width: 480, height: 270 })).toEqual({ width: 480, height: 270 });
    expect(pickMipSize(source, { width: 960, height: 540 })).toEqual({ width: 960, height: 540 });
    expect(pickMipSize(source, { width: 4000, height: 4000 })).toEqual(source);
    expect(pickMipSize(source, { width: 0, height: 0 })).toEqual(source);
  });

  it("goes down to the last level of the chain", () => {
    expect(pickMipSize({ width: 1280, height: 720 }, { width: 1, height: 1 })).toEqual({
      width: 1,
      height: 1,
    });
  });
});

describe("expectedPreviewSize", () => {
  const source = { width: 1920, height: 1080 };
  const bounds = { width: 384, height: 216 };

  it("is the exact fit on macOS and the covering mip on Windows", () => {
    expect(expectedPreviewSize("darwin", source, bounds)).toEqual({ width: 384, height: 216 });
    expect(expectedPreviewSize("win32", source, bounds)).toEqual({ width: 480, height: 270 });
  });

  it("is undefined where there is no native preview tap", () => {
    expect(expectedPreviewSize("linux", source, bounds)).toBeUndefined();
  });
});

describe("appendStatusLog", () => {
  it("puts the newest entry first and keeps at most the limit", () => {
    const log = [
      { at: "2", text: "b" },
      { at: "1", text: "a" },
    ];
    expect(appendStatusLog(log, { at: "3", text: "c" }, 2)).toEqual([
      { at: "3", text: "c" },
      { at: "2", text: "b" },
    ]);
    expect(appendStatusLog(log, { at: "3", text: "c" }, 0)).toEqual([]);
    expect(appendStatusLog(log, { at: "3", text: "c" }, -1)).toEqual([]);
  });
});

describe("parseSize", () => {
  it("parses a WIDTHxHEIGHT preset", () => {
    expect(parseSize("1280x720")).toEqual({ width: 1280, height: 720 });
  });

  it("rejects malformed or empty sizes", () => {
    expect(parseSize("1280")).toBeUndefined();
    expect(parseSize("0x720")).toBeUndefined();
    expect(parseSize("1280x0")).toBeUndefined();
    expect(parseSize(" 1280x720")).toBeUndefined();
  });
});

describe("toSize", () => {
  it("accepts whole sizes from 1 to 8192", () => {
    expect(toSize({ width: 1, height: 8192 })).toEqual({ width: 1, height: 8192 });
  });

  it("rejects anything else that can arrive over IPC", () => {
    for (const value of [
      undefined,
      null,
      "1280x720",
      { width: 0, height: 720 },
      { width: 1280, height: 8193 },
      { width: 12.5, height: 720 },
      { width: "1280", height: 720 },
      { width: Number.NaN, height: 720 },
    ]) {
      expect(toSize(value)).toBeUndefined();
    }
  });
});

describe("isPreviewCheckMessage", () => {
  it("accepts the three message types and nothing else", () => {
    expect(isPreviewCheckMessage({ type: "preview-check-frame" })).toBe(true);
    expect(isPreviewCheckMessage({ type: "preview-check-config" })).toBe(true);
    expect(isPreviewCheckMessage({ type: "preview-check-status" })).toBe(true);
    expect(isPreviewCheckMessage({ type: "preview-frame" })).toBe(false);
    expect(isPreviewCheckMessage(null)).toBe(false);
    expect(isPreviewCheckMessage("preview-check-frame")).toBe(false);
  });
});

describe("expectedPreviewSizes", () => {
  it("covers a source painted 1 px off, which can move the Windows mip a whole level", () => {
    const sizes = expectedPreviewSizes(
      "win32",
      { width: 1280, height: 720 },
      { width: 160, height: 90 },
    );
    expect(sizes?.[0]).toEqual({ width: 160, height: 90 });
    expect(sizes).toContainEqual({ width: 319, height: 180 });
    expect(pickMipSize({ width: 1279, height: 720 }, { width: 160, height: 90 })).toEqual({
      width: 319,
      height: 180,
    });
  });

  it("covers the 722x404 frames a 721x403 pixelExact source paints on a 2x display", () => {
    expect(
      expectedPreviewSizes("darwin", { width: 721, height: 403 }, { width: 4096, height: 4096 }),
    ).toContainEqual({ width: 722, height: 404 });
  });

  it("lists each size once, the exact one first", () => {
    const sizes =
      expectedPreviewSizes("darwin", { width: 1280, height: 720 }, { width: 4096, height: 4096 }) ??
      [];
    expect(sizes[0]).toEqual({ width: 1280, height: 720 });
    expect(sizes).toHaveLength(9);
    expect(sizes.filter((size) => sameSize(size, { width: 1280, height: 720 }))).toHaveLength(1);
  });

  it("does not accept a size 2 px off", () => {
    const sizes =
      expectedPreviewSizes("darwin", { width: 1280, height: 720 }, { width: 4096, height: 4096 }) ??
      [];
    expect(sizes.some((size) => sameSize(size, { width: 1282, height: 720 }))).toBe(false);
  });

  it("clamps the candidates at 1 px", () => {
    expect(
      expectedPreviewSizes("darwin", { width: 1, height: 1 }, { width: 64, height: 64 }),
    ).toEqual([
      { width: 1, height: 1 },
      { width: 2, height: 1 },
      { width: 1, height: 2 },
      { width: 2, height: 2 },
    ]);
  });

  it("is undefined where there is no native preview tap", () => {
    expect(
      expectedPreviewSizes("linux", { width: 1280, height: 720 }, { width: 160, height: 90 }),
    ).toBeUndefined();
  });
});

describe("latestStatus", () => {
  it("is the newest status entry, skipping other events", () => {
    const log = [
      { at: "3", text: "source resized to 640x480" },
      { at: "2", text: "status: preview-unavailable" },
      { at: "1", text: "status: ok" },
    ];
    expect(latestStatus(log)).toEqual({ at: "2", text: "status: preview-unavailable" });
    expect(
      latestStatus([{ at: "1", text: "registered preview 384x216 (active: true)" }]),
    ).toBeUndefined();
  });
});
