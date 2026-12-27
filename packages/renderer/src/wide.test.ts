import { describe, it, expect } from 'vitest';
import { computeFontMetrics } from './font-metrics.js';
import { measureText } from './ttf-font.js';
import { fitFontSize, heroInk, isWide, wideBand } from './wide.js';

const metrics = computeFontMetrics(30, 600);

describe('isWide', () => {
  it('treats full-width rows as wide and half-width splits as stacked', () => {
    expect(isWide(744, metrics)).toBe(true); // landscape full row
    expect(isWide(424, metrics)).toBe(true); // portrait full row
    expect(isWide(290, metrics)).toBe(false); // landscape split half
    expect(isWide(152, metrics)).toBe(false); // portrait split half
  });
});

describe('wideBand', () => {
  const stack = metrics.heroSize + 2 + metrics.bodySize;

  it('is the stack height when it fits', () => {
    expect(wideBand(744, stack, 300, metrics)).toBe(stack);
  });

  it('shrinks to the available height in a squeezed box', () => {
    expect(wideBand(744, stack, metrics.heroSize + 5, metrics)).toBe(metrics.heroSize + 5);
  });

  it('is 0 when the hero does not fit, or the box is not wide', () => {
    expect(wideBand(744, stack, metrics.heroSize - 1, metrics)).toBe(0);
    expect(wideBand(290, stack, 300, metrics)).toBe(0);
  });
});

describe('fitFontSize', () => {
  it('returns the requested size when the text already fits', () => {
    expect(fitFontSize('42', 30, 600, 500)).toBe(30);
  });

  it('shrinks until the text fits the width', () => {
    const fitted = fitFontSize('189.42', 78, 900, 150, 8);
    expect(fitted).toBeLessThan(78);
    expect(measureText('189.42', fitted, 900)).toBeLessThanOrEqual(150);
    expect(measureText('189.42', fitted + 1, 900)).toBeGreaterThan(150);
  });

  it('never goes below the minimum, even if the text still does not fit', () => {
    expect(fitFontSize('189.42', 78, 900, 10, 40)).toBe(40);
  });
});

describe('heroInk', () => {
  it('places digits below the ascender gap, scaling with the font size', () => {
    const small = heroInk(40);
    const big = heroInk(80);
    expect(big.ink).toBeGreaterThan(small.ink);
    expect(big.top).toBeGreaterThan(small.top);
    expect(big.top + big.ink).toBeLessThanOrEqual(80);
  });
});

describe('fitFontSize with several strings', () => {
  it('fits the sum of the separately measured widths', () => {
    const parts = ['AAPL', '189.42'];
    const fitted = fitFontSize(parts, 150, 900, 400, 8);
    const sum = (at: number): number =>
      parts.reduce((total, p) => total + measureText(p, at, 900), 0);
    expect(sum(fitted)).toBeLessThanOrEqual(400);
    expect(sum(fitted + 1)).toBeGreaterThan(400);
  });
});
