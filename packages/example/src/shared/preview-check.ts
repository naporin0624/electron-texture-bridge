// Pure logic shared by the preview check window (#355): the test pattern the
// source bridge renders, the probes that read it back from a preview frame,
// the preview size the native tap should deliver, and the status log.

export type RGB = readonly [r: number, g: number, b: number];

export interface Size {
  readonly width: number;
  readonly height: number;
}

/** A filled rectangle in pattern space, where 0..1 spans the frame. */
export interface PatternRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly color: RGB;
}

/** A point in pattern space and the color a correct preview has there. */
export interface Probe {
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly expected: RGB;
}

const RED: RGB = [255, 0, 0];
const GREEN: RGB = [0, 255, 0];
const BLUE: RGB = [0, 0, 255];
const WHITE: RGB = [255, 255, 255];
const BLACK: RGB = [0, 0, 0];

/** Side of the black orientation marker in the top-left corner, as a fraction of the frame. */
export const MARKER_SIZE = 0.1;
/** Side of the black box in the center that shows the frame counter. */
export const TICKER_SIZE = 0.12;

/**
 * The static pattern: red / green / blue / white quadrants, a black marker in
 * the top-left corner, and a black box in the center for the frame counter.
 * Painted in order, so later rects cover earlier ones.
 *
 * A BGRA swap turns the red quadrant blue (and blue red); a Y flip moves the
 * marker to the bottom-left; an X mirror moves it to the top-right.
 */
export const PATTERN_RECTS: readonly PatternRect[] = [
  { x: 0, y: 0, width: 0.5, height: 0.5, color: RED },
  { x: 0.5, y: 0, width: 0.5, height: 0.5, color: GREEN },
  { x: 0, y: 0.5, width: 0.5, height: 0.5, color: BLUE },
  { x: 0.5, y: 0.5, width: 0.5, height: 0.5, color: WHITE },
  { x: 0, y: 0, width: MARKER_SIZE, height: MARKER_SIZE, color: BLACK },
  {
    x: 0.5 - TICKER_SIZE / 2,
    y: 0.5 - TICKER_SIZE / 2,
    width: TICKER_SIZE,
    height: TICKER_SIZE,
    color: BLACK,
  },
];

/**
 * Probe points, each well inside one solid area so that mip averaging at
 * small preview sizes does not blend in a neighbor.
 */
export const PATTERN_PROBES: readonly Probe[] = [
  { name: "top-left quadrant is red", x: 0.25, y: 0.3, expected: RED },
  { name: "top-right quadrant is green", x: 0.75, y: 0.3, expected: GREEN },
  { name: "bottom-left quadrant is blue", x: 0.25, y: 0.75, expected: BLUE },
  { name: "bottom-right quadrant is white", x: 0.75, y: 0.75, expected: WHITE },
  {
    name: "marker is in the top-left corner",
    x: MARKER_SIZE / 2,
    y: MARKER_SIZE / 2,
    expected: BLACK,
  },
  {
    name: "no marker in the top-right corner",
    x: 1 - MARKER_SIZE / 2,
    y: MARKER_SIZE / 2,
    expected: GREEN,
  },
  {
    name: "no marker in the bottom-left corner",
    x: MARKER_SIZE / 2,
    y: 1 - MARKER_SIZE / 2,
    expected: BLUE,
  },
];

/** Converts a pattern rect to whole pixels of a `size` frame. */
export const rectToPixels = (
  rect: PatternRect,
  size: Size,
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } => {
  const x = Math.round(rect.x * size.width);
  const y = Math.round(rect.y * size.height);
  return {
    x,
    y,
    width: Math.round((rect.x + rect.width) * size.width) - x,
    height: Math.round((rect.y + rect.height) * size.height) - y,
  };
};

/** An RGBA frame as `consumePreviewFrames` delivers it. */
export interface RGBAFrame extends Size {
  readonly data: Uint8ClampedArray;
}

export interface ProbeResult {
  readonly name: string;
  readonly expected: RGB;
  readonly actual: RGB;
  readonly ok: boolean;
}

const pixelAt = (frame: RGBAFrame, x: number, y: number): RGB => {
  const px = Math.min(frame.width - 1, Math.max(0, Math.floor(x * frame.width)));
  const py = Math.min(frame.height - 1, Math.max(0, Math.floor(y * frame.height)));
  const i = (py * frame.width + px) * 4;
  return [frame.data[i] ?? 0, frame.data[i + 1] ?? 0, frame.data[i + 2] ?? 0];
};

const isClose = (a: RGB, b: RGB, tolerance: number): boolean =>
  a.every((value, i) => Math.abs(value - (b[i] ?? 0)) <= tolerance);

/**
 * Reads each probe from the frame and compares it with the expected color.
 * `tolerance` is per channel, to allow for color management and mip
 * filtering.
 */
export const probeFrame = (
  frame: RGBAFrame,
  probes: readonly Probe[],
  tolerance: number,
): readonly ProbeResult[] =>
  probes.map((probe) => {
    const actual = pixelAt(frame, probe.x, probe.y);
    return {
      name: probe.name,
      expected: probe.expected,
      actual,
      ok: isClose(actual, probe.expected, tolerance),
    };
  });

/**
 * Fits `source` inside `bounds` with the aspect ratio kept, never upscaling.
 * Mirrors `syphon_preview_fit_size` / `spout_preview_fit_size`, including the
 * rounding.
 */
export const fitPreviewSize = (source: Size, bounds: Size): Size => {
  const { width: sw, height: sh } = source;
  const { width: mw, height: mh } = bounds;
  if (sw <= 0 || sh <= 0 || mw <= 0 || mh <= 0) return { width: 0, height: 0 };
  if (sw <= mw && sh <= mh) return { width: sw, height: sh };
  if (mw * sh <= mh * sw) {
    return { width: mw, height: Math.max(1, Math.floor((sh * mw + Math.floor(sw / 2)) / sw)) };
  }
  return { width: Math.max(1, Math.floor((sw * mh + Math.floor(sh / 2)) / sh)), height: mh };
};

const mipLevel = (size: number, level: number): number => Math.max(1, size >> level);

const fullMipChain = (source: Size): number =>
  Math.floor(Math.log2(Math.max(source.width, source.height, 1))) + 1;

/**
 * The smallest power-of-two mip level of `source` that still covers the
 * fitted size. Mirrors `spout_preview_pick_mip` with a full mip chain.
 */
export const pickMipSize = (source: Size, bounds: Size): Size => {
  const fit = fitPreviewSize(source, bounds);
  if (fit.width <= 0 || fit.height <= 0) return source;
  const levels = fullMipChain(source);
  // Mip sizes only shrink as the level grows, so the covering levels are a
  // prefix of the chain and the deepest of them is the answer.
  const level = Array.from({ length: levels }, (_, i) => i).reduce(
    (deepest, candidate) =>
      mipLevel(source.width, candidate) >= fit.width &&
      mipLevel(source.height, candidate) >= fit.height
        ? candidate
        : deepest,
    0,
  );
  return { width: mipLevel(source.width, level), height: mipLevel(source.height, level) };
};

/**
 * The size a preview frame should have: an exact fit on macOS, the covering
 * mip level on Windows. `undefined` where there is no native preview tap.
 */
export const expectedPreviewSize = (
  platform: string,
  source: Size,
  bounds: Size,
): Size | undefined => {
  switch (platform) {
    case "darwin":
      return fitPreviewSize(source, bounds);
    case "win32":
      return pickMipSize(source, bounds);
    default:
      return undefined;
  }
};

/** Whether two sizes are equal. */
export const sameSize = (a: Size, b: Size): boolean => a.width === b.width && a.height === b.height;

const OFFSETS = [-1, 0, 1] as const;

/**
 * Every preview size the native tap may deliver when the source paints up to
 * 1 px off the requested size on each axis, which happens at fractional
 * display scaling (e.g. 1279x720 for 1280x720 at 150%). One pixel can move
 * the Windows mip pick a whole level (1280x720 → 160x90, 1279x720 → 319x180
 * for 160x90 bounds), so the check compares against each candidate instead of
 * allowing a fixed slack. Unique, with the exact requested size first;
 * `undefined` where there is no native preview tap.
 */
export const expectedPreviewSizes = (
  platform: string,
  source: Size,
  bounds: Size,
): readonly Size[] | undefined => {
  const sources = OFFSETS.flatMap((dh) =>
    OFFSETS.map((dw) => ({
      width: Math.max(1, source.width + dw),
      height: Math.max(1, source.height + dh),
    })),
  );
  const ordered = [source, ...sources];
  const sizes = ordered.flatMap((candidate) => {
    const size = expectedPreviewSize(platform, candidate, bounds);
    return size ? [size] : [];
  });
  if (sizes.length === 0) return undefined;
  return sizes.filter((size, i) => sizes.findIndex((other) => sameSize(other, size)) === i);
};

export interface StatusLogEntry {
  readonly at: string;
  readonly text: string;
}

/** Adds an entry to the front of the log and keeps at most `limit` entries. */
export const appendStatusLog = (
  log: readonly StatusLogEntry[],
  entry: StatusLogEntry,
  limit: number,
): readonly StatusLogEntry[] => [entry, ...log].slice(0, Math.max(0, limit));

/** The most recent `status: …` entry of a newest-first log, if any. */
export const latestStatus = (log: readonly StatusLogEntry[]): StatusLogEntry | undefined =>
  log.find((entry) => entry.text.startsWith("status: "));

/** Parses a `"<width>x<height>"` preset, such as a `<select>` value. */
export const parseSize = (value: string): Size | undefined => {
  const match = /^(\d+)x(\d+)$/.exec(value);
  if (!match) return undefined;
  const width = parseInt(match[1] ?? "", 10);
  const height = parseInt(match[2] ?? "", 10);
  if (width < 1 || height < 1) return undefined;
  return { width, height };
};
