import { describe, it, expect } from 'vitest';
import { PNG } from 'pngjs';
import { render, renderBoth, rotateFrameBuffer90, frameToPng, createFrameBuffer } from './index.js';
import { getPixel, setNativePixel, aaLevel } from './draw.js';
import { DEVICE_PROFILES } from '@infobento/core';
import type { BentoConfig, GrayModel } from '@infobento/core';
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

describe('E1001 gray model (#344)', () => {
  const e1001: BentoConfig = { ...textConfig, width: 800, height: 480 };
  const model = DEVICE_PROFILES.find((p) => p.id === 'seeed-reterminal-e1001')
    ?.grayModel as GrayModel;

  const levelsOf = (fb: FrameBuffer): Set<number> => {
    const levels = new Set<number>();
    for (const byte of fb.data) levels.add(byte >> 4).add(byte & 0x0f);
    return levels;
  };

  it('draws at 2 bits unless 4 are asked for, and then through the panel model', () => {
    const plain = render(e1001);
    expect(plain.bitsPerPixel).toBe(2);
    expect(plain.grayModel).toBeUndefined();

    const fb = render(e1001, undefined, { bitsPerPixel: 4 });
    expect(fb.bitsPerPixel).toBe(4);
    expect(fb.grayModel?.toneLevels).toEqual([0, 2, 8, 15]);
    expect(fb.data.length).toBe(192_000);
    expect(renderBoth(e1001, { bitsPerPixel: 4 }).portrait.grayModel).toBe(fb.grayModel);
  });

  it('ignores the request on a panel with no 16-level support', () => {
    const fb = render({ ...textConfig, width: 920, height: 680 }, undefined, { bitsPerPixel: 4 });
    expect(fb.bitsPerPixel).toBe(2);
    expect(fb.grayModel).toBeUndefined();
  });

  it('fills the field at the dark gray level and draws text edges with levels between', () => {
    const fb = render(e1001, undefined, { bitsPerPixel: 4 });
    expect(fb.data[0]).toBe(0x88); // the margin: level 8 in both nibbles
    const levels = levelsOf(fb);
    expect(levels.has(15)).toBe(true); // black ink
    const edges = [...levels].filter((l) => l > 0 && l < 8);
    expect(edges.length).toBeGreaterThanOrEqual(3); // an edge ramp, not three tones
  });

  it('picks the measured level nearest the coverage, never darker than the tone', () => {
    expect(aaLevel(model, 15, 0, 0)).toBe(0);
    expect(aaLevel(model, 15, 1)).toBe(15);
    expect(aaLevel(model, 8, 1)).toBe(8); // dark gray stays dark gray
    expect(aaLevel(model, 2, 1)).toBe(2); // light gray stays light gray
    for (const tone of [2, 8, 15]) {
      let last = 0;
      for (let c = 0; c <= 100; c++) {
        const level = aaLevel(model, tone, c / 100);
        expect(level).toBeGreaterThanOrEqual(last); // darker as coverage grows
        expect(level).toBeLessThanOrEqual(tone);
        last = level;
      }
    }
  });

  it('exports a PNG whose grays follow the measured darkness', () => {
    const fb = createFrameBuffer(
      { widthPx: 800, heightPx: 480, deviceId: '' },
      { bitsPerPixel: 4 },
    );
    setNativePixel(fb, 0, 0, 2);
    setNativePixel(fb, 1, 0, 8);
    setNativePixel(fb, 2, 0, 15);
    const png = PNG.sync.read(Buffer.from(frameToPng(fb, 1)));
    // Levels 2, 8 and 15, then an untouched white pixel.
    expect([0, 1, 2, 3].map((x) => png.data[x * 4])).toEqual([154, 47, 0, 255]);
  });

  it('keeps the model through rotation', () => {
    const fb = render(e1001, undefined, { bitsPerPixel: 4 });
    expect(rotateFrameBuffer90(fb).grayModel).toBe(fb.grayModel);
  });
});
