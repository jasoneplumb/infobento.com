import { describe, expect, it, vi } from 'vitest';
import type { BentoBox } from '@infobento/core';
import { resolveDateOffsets } from './date-offsets.js';

const PST = -8 * 3600;
const MST = -7 * 3600;

const date = (id: string, city?: string): BentoBox => ({
  id,
  label: 'Date',
  type: 'date',
  config: { type: 'date', ...(city ? { city } : {}) },
});

const weather = (offset: number): BentoBox => ({
  id: 'w',
  label: 'Weather',
  type: 'weather',
  config: {
    type: 'weather',
    city: 'Denver',
    data: { temperature: 1, condition: 'Clear', high: 2, low: 0, utcOffsetSeconds: offset },
  },
});

const sun: BentoBox = { id: 's', label: 'Sun', type: 'sun', config: { type: 'sun', city: 'Reno' } };

function offsetOf(box: BentoBox | undefined): number | undefined {
  return box?.type === 'date' ? box.config?.data?.utcOffsetSeconds : undefined;
}

describe('resolveDateOffsets (#166, #168, #310)', () => {
  it("uses the date box's own location first", async () => {
    const lookup = vi.fn(() => Promise.resolve(PST));
    const out = await resolveDateOffsets([date('d', 'Portland'), weather(MST)], lookup);
    expect(offsetOf(out[0])).toBe(PST);
    expect(lookup).toHaveBeenCalledWith('Portland');
  });

  it("falls back to the weather box's offset when its own lookup fails", async () => {
    const out = await resolveDateOffsets([date('d', 'Nowhere'), weather(MST)], () =>
      Promise.resolve(undefined),
    );
    expect(offsetOf(out[0])).toBe(MST);
  });

  it('falls back to the first located box city, looked up once for all date boxes', async () => {
    const lookup = vi.fn(() => Promise.resolve(PST));
    const out = await resolveDateOffsets([date('a'), date('b'), sun], lookup);
    expect(out.map(offsetOf)).toEqual([PST, PST, undefined]);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith('Reno');
  });

  it('leaves a date box untouched with no location anywhere', async () => {
    const box = date('d');
    const lookup = vi.fn(() => Promise.resolve(PST));
    const out = await resolveDateOffsets([box], lookup);
    expect(out[0]).toBe(box);
    expect(lookup).not.toHaveBeenCalled();
  });
});
