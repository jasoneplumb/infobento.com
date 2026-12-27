/**
 * Intent: Shared layout helpers for boxes much wider than their content is tall (#354)
 * Context: Hero boxes (aqi, uv, pollen, holidays, countdown, weather, …) stack a
 *   hero value over a detail line, which leaves a wide box empty on the right.
 *   In a wide box the details move beside the hero and the hero grows into the
 *   height the stack used to take.
 * Pattern: Pure functions — measure with the shared font, draw into the frame buffer
 */

import type { FrameBuffer } from './types.js';
import type { FontMetrics } from './font-metrics.js';
import { drawText, drawHeroText, GRAY_DARK, GRAY_LIGHT } from './draw.js';
import { measureText } from './ttf-font.js';

/**
 * A box is "wide" once its content width reaches this many body-font sizes:
 * 12 em is ~360 px at 30 px type, which keeps half-width landscape splits
 * (≈ 10 em) and portrait splits (≈ 5 em) stacked while full-width rows go wide.
 */
const WIDE_MIN_EM = 12;

/**
 * A wide hero may shrink to this share of the stacked hero size so the detail
 * column keeps its full width in a box that is only just wide (e.g. a 449 px
 * half split at 920 px); below that the details clip, as in the stacked layout.
 */
const MIN_WIDE_HERO_SCALE = 0.5;

/** Share of the content width the hero value may occupy in a wide box. */
const WIDE_HERO_MAX_SHARE = 0.55;

/**
 * intent: Decide whether a box has room to put details beside its hero value
 * returns: true when the content width is at least WIDE_MIN_EM body sizes
 */
export function isWide(contentWidth: number, metrics: FontMetrics): boolean {
  return contentWidth >= WIDE_MIN_EM * metrics.bodySize;
}

/**
 * intent: Height a wide layout may use: the stack's own height, or less in a
 *   box the layout squeezed below its content hint
 * returns: the band height, or 0 when the box is not wide or even `minBand`
 *   (default: the stacked hero size) does not fit
 */
export function wideBand(
  contentWidth: number,
  stackHeight: number,
  available: number,
  metrics: FontMetrics,
  minBand: number = metrics.heroSize,
): number {
  if (!isWide(contentWidth, metrics)) return 0;
  const band = Math.min(stackHeight, available);
  return band >= minBand ? band : 0;
}

/**
 * intent: Largest font size not above `size` at which `text` fits `maxWidth`
 * method: Scale linearly, then step down past rounding until the measured width
 *   fits. An array is several strings drawn separately in one row: their
 *   individually measured widths are summed (kerning across a join never applies).
 * returns: a size in [minSize, size]; minSize wins when even that does not fit
 */
export function fitFontSize(
  text: string | readonly string[],
  size: number,
  weight: number,
  maxWidth: number,
  minSize = 8,
): number {
  const width = (at: number): number =>
    (typeof text === 'string' ? [text] : text).reduce(
      (sum, t) => sum + measureText(t, at, weight),
      0,
    );
  if (size <= minSize) return minSize;
  const measured = width(size);
  if (measured <= maxWidth || measured === 0) return size;
  let fitted = Math.max(minSize, Math.floor((size * maxWidth) / measured));
  while (fitted > minSize && width(fitted) > maxWidth) fitted--;
  // Measured widths are rounded, so the linear estimate can land a size short.
  while (fitted < size && width(fitted + 1) <= maxWidth) fitted++;
  return fitted;
}

/** One body-font line of a hero's detail column; light grey unless `emphasis`. */
export interface DetailLine {
  readonly text: string;
  readonly emphasis?: boolean;
}

/** Inter metrics, in em: ascender line and digit/capital height (glyph ink starts below the ascender gap). */
const ASCENDER_EM = 0.969;
const CAP_HEIGHT_EM = 0.727;

/**
 * intent: Measure where hero digits sit inside their text box
 * returns: `top` = blank pixels above the digits, `ink` = the digits' height
 */
export function heroInk(size: number): { top: number; ink: number } {
  return {
    top: Math.round((ASCENDER_EM - CAP_HEIGHT_EM) * size),
    ink: Math.round(CAP_HEIGHT_EM * size),
  };
}

/**
 * intent: Draw a hero value with its detail lines beside it, both centred in the box's content band
 * method: Hero grows to `maxHeight` (the stack's old height) but never past
 *   WIDE_HERO_MAX_SHARE of the width, with its digits (not its text box)
 *   centred in the band. The detail block hangs off the right edge so a
 *   full-width row is used end to end instead of clustering at the left.
 * returns: the drawn hero font size
 */
export function drawHeroBeside(
  fb: FrameBuffer,
  x: number,
  y: number,
  maxWidth: number,
  maxHeight: number,
  heroText: string,
  details: readonly DetailLine[],
  metrics: FontMetrics,
): number {
  const shown = details.filter((d) => d.text !== '');
  const detailWidth = Math.max(
    0,
    ...shown.map((d) => measureText(d.text, metrics.bodySize, metrics.weight)),
  );
  // The hero grows into the stack's height, but must leave the widest detail
  // line its full width (down to MIN_WIDE_HERO_SCALE, below which it clips).
  const heroRoom = Math.max(
    0,
    Math.min(Math.floor(maxWidth * WIDE_HERO_MAX_SHARE), maxWidth - metrics.pad - detailWidth),
  );
  // Start from the band height alone: in a band shorter than the stacked hero
  // (the moon's two-line row) the hero must shrink into it, not overflow above it.
  const heroSize = fitFontSize(
    heroText,
    maxHeight,
    metrics.headingWeight,
    heroRoom,
    Math.round(metrics.heroSize * MIN_WIDE_HERO_SCALE),
  );
  const heroWidth = measureText(heroText, heroSize, metrics.headingWeight);
  const ink = heroInk(heroSize);
  const centred = Math.round((maxHeight - ink.ink) / 2) - ink.top;
  // Clip at the room reserved for the hero (a rasterizer can draw a pixel past its
  // measured advance, which must not land in the detail column), but never below
  // the hero's own width: a squeezed box can leave `heroRoom` smaller than the hero.
  const heroClip = Math.min(maxWidth, Math.max(heroRoom, heroWidth));
  drawHeroText(
    fb,
    x,
    y + Math.max(centred, -ink.top),
    heroText,
    heroClip,
    GRAY_DARK,
    heroSize,
    metrics.headingWeight,
  );

  const room = maxWidth - heroWidth - metrics.pad;
  if (room <= 0 || shown.length === 0) return heroSize;

  const blockWidth = Math.min(room, detailWidth);
  const columnX = x + maxWidth - blockWidth;
  const columnWidth = blockWidth;
  const blockHeight = shown.length * metrics.bodyLineHeight;
  let ly = y + Math.max(0, Math.floor((maxHeight - blockHeight) / 2));
  for (const line of shown) {
    drawText(
      fb,
      columnX,
      ly,
      line.text,
      columnWidth,
      line.emphasis === true ? GRAY_DARK : GRAY_LIGHT,
      metrics.bodySize,
      metrics.weight,
    );
    ly += metrics.bodyLineHeight;
  }
  return heroSize;
}
