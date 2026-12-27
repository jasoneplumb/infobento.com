/**
 * Intent: Guard how much of its box each box type's content uses (#354).
 * Context: Renders every box type on the E1001 in both orientations, in a
 *   full-width row and in a split half, and measures the ink bounding box
 *   inside the box rectangle ("fill"). Soft guards, not goldens: they fail only
 *   when a type regresses past a documented floor, or touches its box edge.
 * Set FILL_REPORT=1 to print the full table (`FILL_REPORT=1 npx vitest run fill`).
 */

import { describe, it, expect } from 'vitest';
import type { BentoConfig } from '@infobento/core';
import { render } from './index.js';
import type { FrameBuffer } from './types.js';

const CITY = 'Portland';

/** One sample config per box type (same data the #354 survey used). */
const SAMPLES: Record<string, Record<string, unknown>> = {
  text: { type: 'text', text: 'Standup w/ team 9:00 AM' },
  weather: {
    type: 'weather',
    city: CITY,
    data: { temperature: 43, condition: 'Partly Cloudy', high: 48, low: 40 },
  },
  forecast: {
    type: 'forecast',
    city: CITY,
    hours: 5,
    entries: [
      { time: '2 PM', temperature: 45, condition: 'Cloudy' },
      { time: '3 PM', temperature: 46, condition: 'Partly Cloudy' },
      { time: '4 PM', temperature: 44, condition: 'Rain' },
      { time: '5 PM', temperature: 42, condition: 'Rain' },
      { time: '6 PM', temperature: 41, condition: 'Clear' },
    ],
  },
  forecast3d: {
    type: 'forecast3d',
    city: CITY,
    days: 3,
    entries: [
      { day: 'Sun', high: 48, low: 40, condition: 'Rain' },
      { day: 'Mon', high: 50, low: 41, condition: 'Cloudy' },
      { day: 'Tue', high: 52, low: 39, condition: 'Clear' },
    ],
  },
  quote: {
    type: 'quote',
    text: 'The world rewards finishers more than starters. Pick one thing on the pile and finish it.',
    author: 'Anonymous',
  },
  countdown: { type: 'countdown', targetDate: '2027-03-14', label: 'Maui' },
  stocks: {
    type: 'stocks',
    symbol: 'AAPL',
    data: { price: 189.42, change: 2.31, changePercent: 1.23 },
  },
  qr: { type: 'qr', url: 'https://www.infobento.com' },
  date: { type: 'date' },
  moon: { type: 'moon' },
  sun: {
    type: 'sun',
    city: CITY,
    data: { sunrise: '7:52 AM', sunset: '4:34 PM', dayLength: '8h 42m' },
  },
  aqi: { type: 'aqi', city: CITY, data: { aqi: 42, category: 'Good', dominantPollutant: 'PM2.5' } },
  uv: { type: 'uv', city: CITY, data: { uvIndex: 3, category: 'Moderate' } },
  pollen: {
    type: 'pollen',
    city: CITY,
    data: { allergen: 'Birch', count: 120, level: 'Moderate' },
  },
  progress: { type: 'progress', label: 'Year', startDate: '2026-01-01', endDate: '2026-12-31' },
  horoscope: {
    type: 'horoscope',
    sign: 'aries',
    text: 'Today favors small, deliberate steps. Finish the thing you started before opening something new.',
  },
  onthisday: {
    type: 'onthisday',
    text: 'The first message crossed the Atlantic by undersea telegraph cable.',
    year: '1858',
    category: 'events',
  },
  holidays: {
    type: 'holidays',
    countryCode: 'US',
    data: { name: "New Year's Day", date: '2027-01-01' },
  },
};

const TYPES = Object.keys(SAMPLES);

/** Where the first box's white interior begins (3 px margin + 1 px edge). */
const ORIGIN = 4;

type Orientation = 'landscape' | 'portrait';
type Context = 'full' | 'split' | 'last' | 'last-split';

export interface Fill {
  readonly boxW: number;
  readonly boxH: number;
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly fillH: number;
  readonly fillV: number;
}

function levelAt(fb: FrameBuffer, x: number, y: number): number {
  const i = y * fb.width + x;
  if (fb.bitsPerPixel === 2) return ((fb.data[i >> 2] ?? 0) >> (6 - 2 * (i & 3))) & 3;
  return ((fb.data[i >> 1] ?? 0) >> (4 - 4 * (i & 1))) & 15;
}

function filler(id: string): Record<string, unknown> {
  return { id, label: id, type: 'text', config: { type: 'text', text: 'filler' } };
}

/**
 * intent: Render one box type as the first box of a 3-box config and measure its ink
 * method: Box rect = the white run from the interior origin; ink = any non-white pixel in it
 */
export function measureFill(
  type: string,
  orientation: Orientation,
  context: Context,
  showHeaders = false,
): Fill {
  const [W, H] = orientation === 'landscape' ? [800, 480] : [480, 800];
  const sample = SAMPLES[type];
  if (!sample) throw new Error(`no sample for ${type}`);
  const target = { id: 'T', label: type, type, config: sample };
  const left = { ...target, split: 'left', splitRatio: 43 };
  const right = { ...filler('f2'), split: 'right' };
  // 'full'/'split' put the target first (its row is exactly its content hint);
  // 'last*' put it last, where the layout gives it every leftover pixel.
  const boxes = {
    full: [target, filler('f1'), filler('f3')],
    split: [left, { ...right, id: 'f1' }, filler('f3')],
    last: [filler('f1'), target],
    'last-split': [filler('f1'), left, right],
  }[context];
  const fb = render({
    refreshesPerDay: 3,
    width: W,
    height: H,
    showHeaders,
    fontSize: 30,
    fontWeight: 0.6,
    cornerRadius: 0,
    padding: 1,
    boxes,
  } as unknown as BentoConfig);

  // The target box is the nth white run down the left interior edge.
  const targetRow = context.startsWith('last') ? 1 : 0;
  let originY = ORIGIN;
  for (let row = 0; row < targetRow; row++) {
    while (levelAt(fb, ORIGIN, originY) === 0) originY++;
    while (levelAt(fb, ORIGIN, originY) !== 0) originY++;
  }
  let boxW = 0;
  while (ORIGIN + boxW < W && levelAt(fb, ORIGIN + boxW, originY) === 0) boxW++;
  let boxH = 0;
  while (originY + boxH < H && levelAt(fb, ORIGIN, originY + boxH) === 0) boxH++;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < boxH; y++) {
    for (let x = 0; x < boxW; x++) {
      if (levelAt(fb, ORIGIN + x, originY + y) === 0) continue;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  }
  if (maxX < 0) {
    return { boxW, boxH, top: boxH, bottom: boxH, left: boxW, right: boxW, fillH: 0, fillV: 0 };
  }
  return {
    boxW,
    boxH,
    top: minY,
    bottom: boxH - 1 - maxY,
    left: minX,
    right: boxW - 1 - maxX,
    fillH: (maxX - minX + 1) / boxW,
    fillV: (maxY - minY + 1) / boxH,
  };
}

/** Content within 1 px of a box edge (the issue's TOUCH-* flag). */
function touches(f: Fill): string[] {
  const out: string[] = [];
  if (f.top <= 1) out.push('top');
  if (f.bottom <= 1) out.push('bottom');
  if (f.left <= 1) out.push('left');
  if (f.right <= 1) out.push('right');
  return out;
}

/** Box types with a wide layout (hero beside details, columns, spread rows). */
const WIDE_TYPES = [
  'weather',
  'forecast',
  'forecast3d',
  'countdown',
  'stocks',
  'date',
  'moon',
  'sun',
  'aqi',
  'uv',
  'pollen',
  'holidays',
];

/** Soft floor for ink width / box width in a full-width row (measured 0.84–0.94). */
const WIDE_MIN_FILL_H = 0.75;

/** Largest top-vs-bottom free-space difference in a stretched row (measured ≤ 27 px). */
const MAX_VERTICAL_IMBALANCE = 35;

/** Each survey renders ~18 full frames; far past vitest's 5 s default. */
const SURVEY_TIMEOUT_MS = 120_000;

const ORIENTATIONS: Orientation[] = ['landscape', 'portrait'];
const CONTEXTS: Context[] = ['full', 'split', 'last', 'last-split'];

describe('box fill (#354)', () => {
  if (process.env.FILL_REPORT === '1') {
    it(
      'prints the fill table',
      () => {
        const lines = [
          'orient    ctx   type        box       top bot left right fillH fillV flags',
        ];
        for (const o of ORIENTATIONS) {
          for (const c of CONTEXTS) {
            for (const t of TYPES) {
              const f = measureFill(t, o, c);
              lines.push(
                `${o.padEnd(9)} ${c.padEnd(5)} ${t.padEnd(11)} ${`${f.boxW}x${f.boxH}`.padEnd(9)} ` +
                  `${String(f.top).padStart(3)} ${String(f.bottom).padStart(3)} ${String(f.left).padStart(4)} ` +
                  `${String(f.right).padStart(5)} ${f.fillH.toFixed(2)}  ${f.fillV.toFixed(2)}  ${touches(f).join(',')}`,
              );
            }
          }
        }
        console.log(lines.join('\n'));
        expect(lines.length).toBeGreaterThan(1);
      },
      SURVEY_TIMEOUT_MS,
    );
  }

  it(
    'pins the header to the top of a stretched box while the content moves into the slack',
    () => {
      for (const o of ORIENTATIONS) {
        const bare = measureFill('weather', o, 'last');
        const headed = measureFill('weather', o, 'last', true);
        // Header ink starts at the top of the box…
        expect(headed.top, `${o} header not at top`).toBeLessThan(bare.top);
        expect(headed.top).toBeLessThanOrEqual(40);
        // …and the content below it is centred, not piled at the top: the free
        // space below is the same order as the free space the content sits under.
        expect(headed.bottom, `${o} content not centred`).toBeLessThan(bare.boxH / 2 - 20);
        expect(touches(headed)).toEqual([]);
      }
    },
    SURVEY_TIMEOUT_MS,
  );

  for (const o of ORIENTATIONS) {
    for (const c of CONTEXTS) {
      it(
        `keeps every box type inside its box and uses its width (${o}, ${c})`,
        () => {
          for (const t of TYPES) {
            const f = measureFill(t, o, c);
            const where = `${t} ${o}/${c} ${JSON.stringify(f)}`;
            expect(f.fillH, `empty: ${where}`).toBeGreaterThan(0);
            // No content within 1 px of a box edge (never clipped or flush).
            expect(touches(f), `touches an edge: ${where}`).toEqual([]);
            // Full-width rows: the types with a wide layout use most of the width.
            if (c === 'full' || c === 'last') {
              if (WIDE_TYPES.includes(t)) {
                expect(f.fillH, `underfilled: ${where}`).toBeGreaterThanOrEqual(WIDE_MIN_FILL_H);
              }
            }
            // Stretched rows: slack is shared, not piled at the bottom.
            if (c === 'last' || c === 'last-split') {
              expect(Math.abs(f.top - f.bottom), `unbalanced: ${where}`).toBeLessThanOrEqual(
                MAX_VERTICAL_IMBALANCE,
              );
            }
          }
        },
        SURVEY_TIMEOUT_MS,
      );
    }
  }
});
