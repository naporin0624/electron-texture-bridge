// Draws the preview check test pattern (see src/shared/preview-check.ts).

import { PATTERN_RECTS, rectToPixels } from "../shared/preview-check";
import type { Size } from "../shared/preview-check";

export const drawPattern = (ctx: CanvasRenderingContext2D, size: Size): void => {
  for (const rect of PATTERN_RECTS) {
    const px = rectToPixels(rect, size);
    ctx.fillStyle = `rgb(${rect.color.join(",")})`;
    ctx.fillRect(px.x, px.y, px.width, px.height);
  }
};
