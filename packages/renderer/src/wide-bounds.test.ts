/**
 * Intent: Regression tests for the wide-layout bounds bugs found in #354 review
 *   rounds 3 and 4: content must stay inside its band / box padding, in both
 *   E1001 orientations (landscape 800x480, portrait 480x800).
 */

import { describe, it, expect } from 'vitest';
import type { BentoConfig } from '@infobento/core';
import { render, createFrameBuffer, computeFontMetrics } from './index.js';
import type { FrameBuffer } from './types.js';
import { drawHeroBeside } from './wide.js';
import { drawForecastRows } from './boxes/forecast-rows.js';
import { belowCaptionFont } from './boxes/qr.js';

const metrics = computeFontMetrics(30, 600);

/** The two E1001 orientations as [name, content width of a full-width row]. */
const ORIENTATIONS = [
  ['landscape', 800, 480],
  ['portrait', 480, 800],
] as const;

function levelAt(fb: FrameBuffer, x: number, y: number): number {
  const i = y * fb.width + x;
  if (fb.bitsPerPixel === 2) return ((fb.data[i >> 2] ?? 0) >> (6 - 2 * (i & 3))) & 3;
  return ((fb.data[i >> 1] ?? 0) >> (4 - 4 * (i & 1))) & 15;
}

/** Row range [y0, y1) and column range [0, width) of `fb` that holds any ink. */
function inkRows(fb: FrameBuffer, y0: number, y1: number): number[] {
  const rows: number[] = [];
  for (let y = y0; y < y1; y++) {
    for (let x = 0; x < fb.width; x++) {
      if (levelAt(fb, x, y) !== 0) {
        rows.push(y);
        break;
      }
    }
  }
  return rows;
}

describe('drawHeroBeside bounds', () => {
  for (const [name, width, height] of ORIENTATIONS) {
    it(`keeps the hero inside a band shorter than the stacked hero (${name})`, () => {
      const fb = createFrameBuffer({ widthPx: width, heightPx: height, deviceId: 'test' });
      const y = 60;
      const band = 40; // shorter than metrics.heroSize (78 at 30 px type)
      expect(band).toBeLessThan(metrics.heroSize);
      // "1dl" has ascender ink above the digit height: it would be drawn above
      // the band if the hero kept its full stacked size.
      drawHeroBeside(fb, 10, y, width - 20, band, '1dl', [{ text: 'Waning' }], metrics);

      expect(inkRows(fb, 0, y)).toEqual([]);
      expect(inkRows(fb, y + band, Math.min(height, y + band + 60))).toEqual([]);
      expect(inkRows(fb, y, y + band).length).toBeGreaterThan(0);
    });
  }
});

/** Render `type` as the first of three boxes and measure the first box's ink. */
function firstBoxFill(
  type: string,
  config: Record<string, unknown>,
  width: number,
  height: number,
): { boxH: number; bottomFree: number } {
  const filler = (id: string): Record<string, unknown> => ({
    id,
    label: id,
    type: 'text',
    config: { type: 'text', text: 'filler' },
  });
  const fb = render({
    refreshesPerDay: 3,
    width,
    height,
    showHeaders: false,
    fontSize: 30,
    fontWeight: 0.6,
    cornerRadius: 0,
    padding: 1,
    boxes: [{ id: 'T', label: type, type, config }, filler('f1'), filler('f2')],
  } as unknown as BentoConfig);

  const origin = 4; // 3 px margin + 1 px edge
  let boxW = 0;
  while (origin + boxW < fb.width && levelAt(fb, origin + boxW, origin) === 0) boxW++;
  let boxH = 0;
  while (origin + boxH < fb.height && levelAt(fb, origin, origin + boxH) === 0) boxH++;
  let maxY = -1;
  for (let y = 0; y < boxH; y++) {
    for (let x = 0; x < boxW; x++) {
      if (levelAt(fb, origin + x, origin + y) !== 0) maxY = Math.max(maxY, y);
    }
  }
  return { boxH, bottomFree: boxH - 1 - maxY };
}

describe('wide layouts keep their content inside the box padding', () => {
  for (const [name, width, height] of ORIENTATIONS) {
    it(`moon: the two-line detail column does not overflow its band (${name})`, () => {
      const { bottomFree } = firstBoxFill('moon', { type: 'moon' }, width, height);
      expect(bottomFree).toBeGreaterThanOrEqual(metrics.pad);
    });

    // Invariant guard, not a regression test: at 30 px type the stacked sun height
    // already exceeds the column layout, so this only fails for other metrics.
    it(`sun: a wide row is at least as tall as its column layout (${name})`, () => {
      const { boxH } = firstBoxFill(
        'sun',
        {
          type: 'sun',
          city: 'Portland',
          data: { sunrise: '7:52 AM', sunset: '4:34 PM', dayLength: '8h 42m' },
        },
        width,
        height,
      );
      expect(boxH).toBeGreaterThanOrEqual(
        2 * metrics.pad + metrics.bodySize + 2 + metrics.heroSize,
      );
    });
  }
});

describe('drawForecastRows overflow guard', () => {
  it('draws a row that fits at the shrunk font even though it would not at the body size', () => {
    const fb = createFrameBuffer({ widthPx: 800, heightPx: 480, deviceId: 'test' });
    const rows = [1, 2, 3].map((n) => ({
      lead: `${String(n)} PM`,
      value: `4${String(n)}°`,
      tail: 'Rain',
    }));
    const y = 20;
    const pitch = metrics.bodySize + metrics.rowGap;
    const shrunk = 8; // a 40 px wide table shrinks to the minimum row font
    // The third row starts at y + 2*pitch: it fits at 8 px, but not at the 30 px body size.
    const maxY = y + 2 * pitch + shrunk;
    drawForecastRows(fb, 10, y, 40, maxY, rows, metrics);

    expect(inkRows(fb, y + 2 * pitch, y + 2 * pitch + shrunk).length).toBeGreaterThan(0);
  });
});

describe('belowCaptionFont', () => {
  for (const [name, width] of ORIENTATIONS) {
    const bodyWidth = width - 56; // a full-width row's content width, roughly
    it(`captions at the room below when it is under the body size (${name})`, () => {
      const room = metrics.bodySize - 8;
      const font = belowCaptionFont('infobento.com', metrics, bodyWidth, room);
      expect(font).toBeGreaterThan(0);
      expect(font).toBeLessThanOrEqual(room);
    });

    it(`never exceeds the body size when there is plenty of room (${name})`, () => {
      const font = belowCaptionFont('infobento.com', metrics, bodyWidth, 200);
      expect(font).toBe(metrics.bodySize);
    });

    it(`gives up (0) when even the smallest caption font does not fit (${name})`, () => {
      expect(belowCaptionFont('infobento.com', metrics, bodyWidth, 5)).toBe(0);
    });
  }
});
