/**
 * Intent: Shared three-column row table for the forecast boxes (lead / value / tail)
 * Context: forecast (time, temp, condition) and forecast3d (day, hi/lo, condition)
 *   differ only in their strings, so the column sizing lives here once.
 * Pattern: Pure function — measures with the shared font, draws into the frame buffer
 */

import type { FrameBuffer } from '../types.js';
import type { FontMetrics } from '../font-metrics.js';
import { drawText, GRAY_LIGHT } from '../draw.js';
import { measureText } from '../ttf-font.js';

/** One table row: a muted lead cell, a value cell, and a trailing description. */
export interface ForecastRow {
  readonly lead: string;
  readonly value: string;
  readonly tail: string;
}

/** Smallest font the table shrinks to before it gives up and clips. */
const MIN_ROW_FONT = 8;

/** Spare width is shared between the two column gaps, each up to this many body sizes. */
const MAX_GAP_EM = 6;

/**
 * intent: Draw forecast rows as aligned columns that always stay inside `maxWidth`
 * method: Shrink the font until lead + value fit; then, if the widest tail also
 *   fits, spread the spare width over the two gaps so a wide box is used end to
 *   end; otherwise the tail takes what is left (clipped at the content edge)
 * effect: One row per `bodySize + rowGap`, stopping at the first row that
 *   would cross `maxY` — the same pitch the content-aware height hint assumes
 */
export function drawForecastRows(
  fb: FrameBuffer,
  x: number,
  y: number,
  maxWidth: number,
  maxY: number,
  rows: readonly ForecastRow[],
  metrics: FontMetrics,
): void {
  if (rows.length === 0) return;

  const widest = (pick: (r: ForecastRow) => string, size: number): number =>
    Math.max(...rows.map((r) => measureText(pick(r), size, metrics.weight)));
  const minGap = Math.round(metrics.bodyAdvance * 0.6);

  let size = metrics.bodySize;
  while (
    size > MIN_ROW_FONT &&
    widest((r) => r.lead, size) + minGap + widest((r) => r.value, size) > maxWidth
  ) {
    size--;
  }

  const leadWidth = widest((r) => r.lead, size);
  const valueWidth = widest((r) => r.value, size);
  const tailWidth = widest((r) => r.tail, size);
  const spare = maxWidth - leadWidth - valueWidth - tailWidth - 2 * minGap;
  const gap =
    spare > 0 ? minGap + Math.min(Math.floor(spare / 2), MAX_GAP_EM * metrics.bodySize) : minGap;

  const valueX = x + leadWidth + gap;
  const tailX = valueX + valueWidth + gap;
  const valueRoom = x + maxWidth - valueX;
  const tailRoom = x + maxWidth - tailX;
  const rowHeight = metrics.bodySize + metrics.rowGap;
  let cy = y;

  for (const row of rows) {
    // Rows are drawn at the fitted `size`, so that is what has to fit above maxY
    // (the pitch stays bodySize + rowGap to match the content-aware height hint).
    if (cy + size > maxY) return;
    drawText(fb, x, cy, row.lead, leadWidth, GRAY_LIGHT, size, metrics.weight);
    if (valueRoom > 0) {
      drawText(
        fb,
        valueX,
        cy,
        row.value,
        Math.min(valueWidth, valueRoom),
        undefined,
        size,
        metrics.weight,
      );
    }
    if (tailRoom > 0) {
      drawText(fb, tailX, cy, row.tail, tailRoom, undefined, size, metrics.weight);
    }
    cy += rowHeight;
  }
}
