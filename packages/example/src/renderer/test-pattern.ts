// Source page of the preview check bridge (#355): the static test pattern,
// redrawn every animation frame with a frame counter in the center box so the
// offscreen window keeps painting. Follows the window size, so the pattern
// fills the frame after `bridge.resize()`.

import { MARKER_SIZE, TICKER_SIZE } from "../shared/preview-check";
import { drawPattern } from "./draw-pattern";

const canvas = document.querySelector<HTMLCanvasElement>("#stage");
const ctx = canvas?.getContext("2d");

const fitCanvas = (stage: HTMLCanvasElement): void => {
  if (stage.width === window.innerWidth && stage.height === window.innerHeight) return;
  stage.width = window.innerWidth;
  stage.height = window.innerHeight;
};

const drawLabels = (
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  frame: number,
): void => {
  // The label sits next to the marker, not on it, so the marker probe reads
  // solid black.
  context.fillStyle = "#000";
  context.textAlign = "left";
  context.textBaseline = "middle";
  context.font = `bold ${Math.max(8, Math.round((MARKER_SIZE * height) / 2))}px sans-serif`;
  context.fillText("TOP-LEFT", MARKER_SIZE * width * 1.2, (MARKER_SIZE * height) / 2);
  context.fillStyle = "#fff";
  context.textAlign = "center";
  context.font = `${Math.max(8, Math.round((TICKER_SIZE * height) / 3))}px monospace`;
  context.fillText(`${frame}`, width / 2, height / 2);
};

const draw = (stage: HTMLCanvasElement, context: CanvasRenderingContext2D, frame: number): void => {
  fitCanvas(stage);
  drawPattern(context, { width: stage.width, height: stage.height });
  drawLabels(context, stage.width, stage.height, frame);
  requestAnimationFrame(() => draw(stage, context, frame + 1));
};

if (canvas && ctx) draw(canvas, ctx, 0);
