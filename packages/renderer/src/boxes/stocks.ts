/**
 * Intent: Render a stocks bento box — ticker symbol, price, and change
 * Context: Called by the main render() dispatcher for boxes with type 'stocks'
 * Pattern: Pure function — reads LayoutBox + config, draws into frame buffer
 * Design: Header with icon, hero symbol, price in hero font, change line in body font
 */

import type { FrameBuffer } from '../index.js';
import type { LayoutBox, StocksBoxConfig } from '@infobento/core';
import type { FontMetrics } from '../font-metrics.js';
import { drawText, drawHeroText, GRAY_DARK, GRAY_LIGHT } from '../draw.js';
import { measureText } from '../ttf-font.js';
import { fitFontSize, heroInk, wideBand } from '../wide.js';
import { drawBoxHeader } from './header.js';

/**
 * intent: Format a price change with sign prefix and percentage
 * method: Prefix with + or - (negative already has -), format to 2 decimal places.
 *   When a duration is provided, append it after a middle dot so the change
 *   reads "+2.45 (+1.23%) · 1mo" — disambiguates 1-day vs longer-range moves.
 */
function formatChange(change: number, changePercent: number, duration?: string): string {
  const sign = change >= 0 ? '+' : '';
  const base = `${sign}${change.toFixed(2)} (${sign}${changePercent.toFixed(2)}%)`;
  return duration ? `${base} \u00b7 ${duration}` : base;
}

/**
 * intent: Wide box — symbol at the left and price at the right of one hero row,
 *   with the change line beneath, the block centred in the stack's height
 * method: The hero row scales to the stack's height but never past the width
 *   (symbol + price + a pad gap), so it spans a full-width row
 * returns: false, drawing nothing, when symbol and price cannot share the row
 *   even at half the stacked hero size (the caller then stacks them)
 */
function renderWide(
  fb: FrameBuffer,
  x: number,
  y: number,
  maxWidth: number,
  stackHeight: number,
  config: StocksBoxConfig,
  data: NonNullable<StocksBoxConfig['data']>,
  metrics: FontMetrics,
): boolean {
  const priceStr = data.price.toFixed(2);
  const changeStr = formatChange(data.change, data.changePercent, config.duration);
  const changeGap = metrics.rowGap;
  const rowWidth = maxWidth - metrics.pad;
  const heroSize = fitFontSize(
    `${config.symbol}${priceStr}`,
    stackHeight - metrics.bodySize - changeGap,
    metrics.headingWeight,
    rowWidth,
    Math.round(metrics.heroSize / 2),
  );
  // The two strings are drawn separately, so check their widths summed, not the
  // concatenation (kerning across the join would make that look narrower).
  const symbolWidth = measureText(config.symbol, heroSize, metrics.headingWeight);
  if (symbolWidth + measureText(priceStr, heroSize, metrics.headingWeight) > rowWidth) {
    return false;
  }
  const ink = heroInk(heroSize);
  const inkTop =
    y + Math.max(0, Math.floor((stackHeight - ink.ink - changeGap - metrics.bodySize) / 2));

  drawHeroText(
    fb,
    x,
    inkTop - ink.top,
    config.symbol,
    maxWidth,
    GRAY_DARK,
    heroSize,
    metrics.headingWeight,
  );
  const priceWidth = measureText(priceStr, heroSize, metrics.headingWeight);
  drawHeroText(
    fb,
    x + maxWidth - priceWidth,
    inkTop - ink.top,
    priceStr,
    priceWidth,
    GRAY_DARK,
    heroSize,
    metrics.headingWeight,
  );
  drawText(
    fb,
    x,
    inkTop + ink.ink + changeGap,
    changeStr,
    maxWidth,
    GRAY_LIGHT,
    metrics.bodySize,
    metrics.weight,
  );
  return true;
}

/**
 * intent: Render a complete stocks bento box into the frame buffer
 * method: Icon + label header, hero symbol, hero price, change line, bottom rule
 * effect: Fills the allocated LayoutBox region without borders
 */
export function renderStocksBox(
  fb: FrameBuffer,
  layout: LayoutBox,
  config: StocksBoxConfig,
  metrics: FontMetrics,
  showHeaders = true,
): void {
  const { x, y, width, height } = layout;
  let cy = y + metrics.pad;

  // Header: icon + label
  if (showHeaders) cy = drawBoxHeader(fb, layout, metrics);

  const contentWidth = width - metrics.pad * 2;
  if (contentWidth <= 0) return;

  // The wide row needs one hero line plus the change line; a squeezed box gets
  // whatever height is left.
  const band = config.data
    ? wideBand(
        contentWidth,
        metrics.heroSize + 2 + metrics.heroSize + 4 + metrics.bodySize,
        y + height - metrics.pad - cy,
        metrics,
        metrics.heroSize + metrics.rowGap + metrics.bodySize,
      )
    : 0;
  if (
    config.data &&
    band > 0 &&
    renderWide(fb, x + metrics.pad, cy, contentWidth, band, config, config.data, metrics)
  ) {
    return;
  }

  // A hero string wider than the box would run across the divider, so it
  // shrinks (down to half size) to fit the content width.
  const heroFont = (text: string): number =>
    fitFontSize(
      text,
      metrics.heroSize,
      metrics.headingWeight,
      contentWidth,
      Math.round(metrics.heroSize / 2),
    );

  // Hero symbol (e.g. "AAPL")
  drawHeroText(
    fb,
    x + metrics.pad,
    cy,
    config.symbol,
    contentWidth,
    GRAY_DARK,
    heroFont(config.symbol),
    metrics.headingWeight,
  );
  cy += metrics.heroSize + 2;

  if (config.data) {
    // Price in hero font
    const priceStr = config.data.price.toFixed(2);
    if (cy + metrics.heroSize <= y + height - metrics.pad) {
      drawHeroText(
        fb,
        x + metrics.pad,
        cy,
        priceStr,
        contentWidth,
        GRAY_DARK,
        heroFont(priceStr),
        metrics.headingWeight,
      );
      cy += metrics.heroSize + 4;
    }

    // Change line in body font (with duration suffix when available)
    const changeStr = formatChange(config.data.change, config.data.changePercent, config.duration);
    if (cy + metrics.bodySize <= y + height - metrics.pad) {
      drawText(
        fb,
        x + metrics.pad,
        cy,
        changeStr,
        width - metrics.pad * 2,
        GRAY_LIGHT,
        metrics.bodySize,
        metrics.weight,
      );
      cy += metrics.bodySize + metrics.pad;
    }
  } else {
    // No data available
    if (cy + metrics.bodySize <= y + height - metrics.pad) {
      drawText(
        fb,
        x + metrics.pad,
        cy,
        'No data',
        width - metrics.pad * 2,
        GRAY_LIGHT,
        metrics.bodySize,
        metrics.weight,
      );
      cy += metrics.bodySize + metrics.pad;
    }
  }
}
