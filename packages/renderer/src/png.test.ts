import { describe, it, expect } from 'vitest';
import { PNG } from 'pngjs';
import { render, renderBoth, rotateFrameBuffer90, frameToPng } from './index.js';
import { getPixel } from './draw.js';
import type { BentoConfig } from '@infobento/core';
import type { FrameBuffer } from './types.js';

const textConfig: BentoConfig = {
  boxes: [
    {
      id: '1',
      type: 'text',
      label: 'Test',
      config: { type: 'text', text: 'Hello InfoBento' },
    },
  ],
  refreshesPerDay: 1,
};

describe('frameToPng', () => {
  it('produces valid PNG data (starts with PNG signature)', () => {
    const fb = render(textConfig);
    const png = frameToPng(fb);

    // PNG signature: 0x89 P N G \r \n 0x1A \n
    expect(png[0]).toBe(0x89);
    expect(png[1]).toBe(0x50); // P
    expect(png[2]).toBe(0x4e); // N
    expect(png[3]).toBe(0x47); // G
  });

  it('produces non-trivial output for a rendered config', () => {
    const fb = render(textConfig);
    const png = frameToPng(fb);

    // A rendered text box should produce a PNG larger than just the header
    expect(png.length).toBeGreaterThan(100);
  });

  it('respects scale parameter', () => {
    const fb = render(textConfig);
    const png1x = frameToPng(fb, 1);
    const png3x = frameToPng(fb, 3);

    // 3x scale should produce a larger PNG than 1x
    expect(png3x.length).toBeGreaterThan(png1x.length);
  });

  it('produces output for empty config', () => {
    const emptyConfig: BentoConfig = { boxes: [], refreshesPerDay: 1 };
    const fb = render(emptyConfig);
    const png = frameToPng(fb);

    // Still valid PNG even with no boxes (all white)
    expect(png[0]).toBe(0x89);
    expect(png.length).toBeGreaterThan(0);
  });

  it('renders white pixels for zero levels', () => {
    // All-zero frame buffer = all white (level 0). 8 pixels at 2bpp = 2 bytes.
    const whiteFb: FrameBuffer = {
      width: 8,
      height: 1,
      bitsPerPixel: 2,
      data: new Uint8Array([0x00, 0x00]),
    };
    const pngBytes = frameToPng(whiteFb, 1);
    const decoded = PNG.sync.read(Buffer.from(pngBytes));
    // R channel of pixel 0 should be 0xff (white)
    expect(decoded.data[0]).toBe(0xff);
  });

  it('renders black pixels for level 3', () => {
    // Pixel 0 at level 3 (black) = bits 7-6 set = 0b11000000. 8 pixels = 2 bytes.
    const blackFb: FrameBuffer = {
      width: 8,
      height: 1,
      bitsPerPixel: 2,
      data: new Uint8Array([0b11000000, 0x00]),
    };
    const pngBytes = frameToPng(blackFb, 1);
    const decoded = PNG.sync.read(Buffer.from(pngBytes));
    // pixel (0,0) should be black (R=0), pixel (1,0) should be white (R=255)
    expect(decoded.data[0]).toBe(0x00);
    expect(decoded.data[4]).toBe(0xff);
  });
});

describe('16-level panels (reTerminal E1003): render to PNG', () => {
  const config: BentoConfig = {
    boxes: [{ id: '1', type: 'text', label: 'Motto', config: { type: 'text', text: 'Hello' } }],
    refreshesPerDay: 1,
    width: 1872,
    height: 1404,
  };

  it('packs two pixels per byte', () => {
    const fb = render(config);
    expect(fb.bitsPerPixel).toBe(4);
    expect(fb.data.length).toBe((1872 / 2) * 1404);
    expect(renderBoth(config).portrait.data.length).toBe((1404 / 2) * 1872);
  });

  it('uses gray levels that 2 bits cannot express', () => {
    const fb = render(config);
    const levels = new Set<number>();
    for (const byte of fb.data) levels.add(byte >> 4).add(byte & 0x0f);
    expect([...levels].some((level) => level % 5 !== 0)).toBe(true);
  });

  it('keeps native levels through rotation and PNG export', () => {
    const fb = render(config);
    const rotated = rotateFrameBuffer90(fb);
    const png = PNG.sync.read(Buffer.from(frameToPng(fb, 1)));
    for (let x = 0; x < 200; x++) {
      const level = getPixel(fb, x, 40);
      expect(getPixel(rotated, fb.height - 41, x)).toBe(level);
      expect(png.data[(40 * fb.width + x) * 4]).toBe(255 - level * 17);
    }
  });

  it('leaves the 4-level panels at 2 bits', () => {
    const fb = render({ ...config, width: 800, height: 480 });
    expect(fb.bitsPerPixel).toBe(2);
    expect(fb.data.length).toBe(200 * 480);
  });
});
