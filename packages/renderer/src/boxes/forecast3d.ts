/**
 * Intent: Render a daily forecast bento box — single line per day
 *         (day count from config.days, default 3)
 * Context: Called by the main render() dispatcher for boxes with type 'forecast3d'
 * Pattern: Pure function — reads LayoutBox + config, draws into frame buffer
 *
 * Layout: Mon 72/58 Clear
 */

import type { FrameBuffer } from '../index.js';
import type { LayoutBox, Forecast3DBoxConfig } from '@infobento/core';
import type { FontMetrics } from '../font-metrics.js';
import { drawText, drawTextWrapped, GRAY_LIGHT } from '../draw.js';
import { drawBoxHeader } from './header.js';
import { drawForecastRows } from './forecast-rows.js';

export function renderForecast3DBox(
  fb: FrameBuffer,
  layout: LayoutBox,
  config: Forecast3DBoxConfig,
  metrics: FontMetrics,
  showHeaders = true,
): void {
  const pad = metrics.pad;
  const { x, y, width, height } = layout;
  let cy = y + pad;

  const count = config.days ?? 3;

  if (showHeaders) cy = drawBoxHeader(fb, layout, metrics);

  const contentWidth = width - pad * 2;
  const contentEnd = y + height - pad;
  if (contentWidth <= 0) return;

  const entries = config.entries ?? [];
  if (entries.length === 0) {
    renderPlaceholder(fb, x + pad, cy, contentWidth, contentEnd, config.city, metrics);
  } else {
    const rows = entries.slice(0, count).map((e) => ({
      lead: e.day,
      value: `${Math.round(e.high)}°/${Math.round(e.low)}°`,
      tail: e.condition,
    }));
    drawForecastRows(fb, x + pad, cy, contentWidth, contentEnd, rows, metrics);
  }
}

function renderPlaceholder(
  fb: FrameBuffer,
  x: number,
  y: number,
  maxWidth: number,
  maxY: number,
  city: string,
  metrics: FontMetrics,
): void {
  let cy = y;
  drawTextWrapped(
    fb,
    x,
    cy,
    city,
    maxWidth,
    maxY - cy,
    GRAY_LIGHT,
    metrics.bodySize,
    metrics.weight,
  );
  cy += metrics.bodySize + 2;
  if (cy + metrics.bodySize > maxY) return;
  drawText(fb, x, cy, 'No data', maxWidth, GRAY_LIGHT, metrics.bodySize, metrics.weight);
}
