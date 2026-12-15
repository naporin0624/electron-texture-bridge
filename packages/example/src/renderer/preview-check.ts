// Preview check page (#355): draws each forwardPreviewFrames frame next to the
// expected pattern, probes it, and compares its size with the size the native
// tap should deliver on this platform.

import {
  appendStatusLog,
  expectedPreviewSizes,
  latestStatus,
  parseSize,
  PATTERN_PROBES,
  probeFrame,
  sameSize,
} from "../shared/preview-check";
import { isPreviewCheckMessage } from "../shared/preview-check-ipc";
import { drawPattern } from "./draw-pattern";

import type { ProbeResult, RGB, RGBAFrame, Size, StatusLogEntry } from "../shared/preview-check";
import type { PreviewCheckApi, PreviewCheckConfig } from "../shared/preview-check-ipc";

declare global {
  interface Window {
    readonly previewCheck: PreviewCheckApi;
  }
}

/** Per-channel tolerance for color management and mip filtering. */
const PROBE_TOLERANCE = 40;
const LOG_LIMIT = 200;

const element = <T extends HTMLElement>(id: string, type: new () => T): T => {
  const found = document.getElementById(id);
  if (!(found instanceof type)) throw new Error(`#${id} is missing`);
  return found;
};

const ui = {
  verdict: element("verdict", HTMLSpanElement),
  thumbnail: element("thumbnail", HTMLCanvasElement),
  reference: element("reference", HTMLCanvasElement),
  platform: element("platform", HTMLElement),
  source: element("source", HTMLElement),
  bounds: element("bounds", HTMLElement),
  expected: element("expected", HTMLElement),
  received: element("received", HTMLElement),
  frames: element("frames", HTMLElement),
  fps: element("fps", HTMLElement),
  status: element("status", HTMLElement),
  probes: element("probes", HTMLTableSectionElement),
  sourceSize: element("source-size", HTMLSelectElement),
  boundsSize: element("bounds-size", HTMLSelectElement),
  applySource: element("apply-source", HTMLButtonElement),
  applyBounds: element("apply-bounds", HTMLButtonElement),
  reopen: element("reopen", HTMLButtonElement),
  controlResult: element("control-result", HTMLSpanElement),
  log: element("log", HTMLOListElement),
};

const state: {
  config: PreviewCheckConfig | undefined;
  last: RGBAFrame | undefined;
  frames: number;
  framesThisSecond: number;
  log: readonly StatusLogEntry[];
} = { config: undefined, last: undefined, frames: 0, framesThisSecond: 0, log: [] };

const formatSize = (size: Size | undefined): string =>
  size ? `${size.width}x${size.height}` : "-";

/** The exact expected size first, then those for a source painted 1 px off. */
const expectedSizes = (): readonly Size[] | undefined => {
  const { config } = state;
  if (!config) return undefined;
  return expectedPreviewSizes(config.platform, config.source, config.bounds);
};

const swatch = (color: RGB): HTMLSpanElement => {
  const span = document.createElement("span");
  span.className = "swatch";
  span.style.background = `rgb(${color.join(",")})`;
  return span;
};

const cell = (...children: Array<Node | string>): HTMLTableCellElement => {
  const td = document.createElement("td");
  td.append(...children);
  return td;
};

const probeRow = (result: ProbeResult): HTMLTableRowElement => {
  const row = document.createElement("tr");
  const verdict = cell(result.ok ? "PASS" : "FAIL");
  verdict.className = result.ok ? "pass" : "fail";
  row.append(
    cell(result.name),
    cell(swatch(result.expected), ` ${result.expected.join(",")}`),
    cell(swatch(result.actual), ` ${result.actual.join(",")}`),
    verdict,
  );
  return row;
};

const drawThumbnail = (frame: RGBAFrame): void => {
  const { thumbnail, reference } = ui;
  if (thumbnail.width !== frame.width || thumbnail.height !== frame.height) {
    thumbnail.width = frame.width;
    thumbnail.height = frame.height;
    reference.width = frame.width;
    reference.height = frame.height;
    const refCtx = reference.getContext("2d");
    if (refCtx) drawPattern(refCtx, frame);
  }
  thumbnail
    .getContext("2d")
    ?.putImageData(
      new ImageData(new Uint8ClampedArray(frame.data), frame.width, frame.height),
      0,
      0,
    );
};

const renderVerdict = (probesOk: boolean, sizeOk: boolean | undefined): void => {
  const ok = probesOk && sizeOk !== false;
  ui.verdict.textContent = ok ? "PASS" : `FAIL${sizeOk === false ? " (size)" : ""}`;
  ui.verdict.className = ok ? "pass" : "fail";
};

/** Probes and verdict for the latest frame (once a second, not per frame). */
const renderChecks = (): void => {
  const frame = state.last;
  if (!frame) return;
  const results = probeFrame(frame, PATTERN_PROBES, PROBE_TOLERANCE);
  ui.probes.replaceChildren(...results.map(probeRow));
  const expected = expectedSizes();
  const sizeOk = expected ? expected.some((size) => sameSize(size, frame)) : undefined;
  ui.received.textContent = `${formatSize(frame)}${sizeOk === false ? " (does not match)" : ""}`;
  ui.received.className = sizeOk === false ? "fail" : "";
  renderVerdict(
    results.every((result) => result.ok),
    sizeOk,
  );
};

const renderConfig = (config: PreviewCheckConfig): void => {
  state.config = config;
  ui.platform.textContent = config.platform;
  ui.source.textContent = formatSize(config.source);
  ui.bounds.textContent = formatSize(config.bounds);
  const [exact, ...nearby] = expectedSizes() ?? [];
  ui.expected.textContent = exact
    ? `${formatSize(exact)}${nearby.length > 0 ? ` (source ±1 px: ${nearby.map(formatSize).join(", ")})` : ""}`
    : "no native preview on this platform";
  renderChecks();
};

const renderStatus = (): void => {
  const entry = latestStatus(state.log);
  ui.status.textContent = entry ? `${entry.text.slice("status: ".length)} (${entry.at})` : "-";
  ui.status.className = entry && entry.text !== "status: ok" ? "fail" : "";
};

const renderLog = (): void => {
  ui.log.replaceChildren(
    ...state.log.map((entry) => {
      const item = document.createElement("li");
      item.textContent = `${entry.at} ${entry.text}`;
      if (entry.text.startsWith("status: ") && entry.text !== "status: ok") item.className = "fail";
      return item;
    }),
  );
};

const addLog = (entry: StatusLogEntry): void => {
  state.log = appendStatusLog(state.log, entry, LOG_LIMIT);
  renderLog();
  renderStatus();
};

const onFrame = (frame: RGBAFrame): void => {
  const firstFrame = state.last === undefined;
  state.last = frame;
  state.frames += 1;
  state.framesThisSecond += 1;
  drawThumbnail(frame);
  if (firstFrame) renderChecks();
};

window.addEventListener("message", (event) => {
  const message: unknown = event.data;
  if (!isPreviewCheckMessage(message)) return;
  switch (message.type) {
    case "preview-check-frame":
      onFrame(message);
      return;
    case "preview-check-config":
      renderConfig(message.config);
      return;
    case "preview-check-status":
      addLog(message.entry);
      return;
  }
});

const report = (text: string): void => {
  ui.controlResult.textContent = text;
};

const selectedSize = (select: HTMLSelectElement): Size | undefined => parseSize(select.value);

ui.applySource.addEventListener("click", async () => {
  const size = selectedSize(ui.sourceSize);
  if (!size) return;
  const error = await window.previewCheck.resizeSource(size);
  report(error ? `resize failed: ${error}` : `source ${formatSize(size)}`);
});

ui.applyBounds.addEventListener("click", async () => {
  const size = selectedSize(ui.boundsSize);
  if (!size) return;
  try {
    await window.previewCheck.setBounds(size);
    report(`bounds ${formatSize(size)}`);
  } catch (error) {
    report(`set bounds failed: ${error instanceof Error ? error.message : `${error}`}`);
  }
});

ui.reopen.addEventListener("click", async () => {
  await window.previewCheck.reopen();
});

setInterval(() => {
  ui.frames.textContent = `${state.frames}`;
  ui.fps.textContent = `${state.framesThisSecond}`;
  state.framesThisSecond = 0;
  renderChecks();
}, 1000);

// The registration and its first status are logged before this page listens
// (and the bridge never repeats a status), so start from main's copy of the
// log. Entries that streamed in before the reply are part of that copy:
// replace rather than merge, so none shows twice.
const load = async (): Promise<void> => {
  renderConfig(await window.previewCheck.getConfig());
  state.log = await window.previewCheck.getLog();
  renderLog();
  renderStatus();
};

void load();
