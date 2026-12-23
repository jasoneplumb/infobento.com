/**
 * Intent: Convert packed grayscale frame buffers to PNG images for preview and testing
 * Context: Called by /api/preview endpoint and used for visual verification
 * Pattern: Pure function — FrameBuffer in, PNG Uint8Array out
 * Future: Add color themes (dark mode inversion), configurable scale
 */

import { PNG } from 'pngjs';
import type { FrameBuffer } from './types.js';
import { getPixel, maxNativeLevel } from './draw.js';

/**
 * intent: Convert a frame buffer to a scaled PNG image
 * method: Expand each source pixel to a scale×scale block of grayscale pixels
 * effect: Output PNG dimensions are (fb.width * scale) × (fb.height * scale)
 */
export function frameToPng(fb: FrameBuffer, scale = 3): Uint8Array {
  if (!Number.isInteger(scale) || scale < 1) {
    throw new RangeError(`scale must be a positive integer, got ${scale}`);
  }
  const outWidth = fb.width * scale;
  const outHeight = fb.height * scale;
  const png = new PNG({ width: outWidth, height: outHeight, colorType: 0 });

  // 8-bit gray per native level: even steps (0x55 at 2 bits, 0x11 at 4), or, on a
  // frame with a gray model, by the level's measured darkness.
  const model = fb.grayModel;
  const grayOf = Array.from({ length: maxNativeLevel(fb) + 1 }, (_, level) =>
    model
      ? Math.round(0xff * (1 - (model.darkness[level] ?? 0)))
      : 0xff - (level * 0xff) / maxNativeLevel(fb),
  );

  for (let srcY = 0; srcY < fb.height; srcY++) {
    for (let srcX = 0; srcX < fb.width; srcX++) {
      const gray = grayOf[getPixel(fb, srcX, srcY)] ?? 0xff;

      // Fill scale×scale block in output
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const outX = srcX * scale + dx;
          const outY = srcY * scale + dy;
          // pngjs data buffer is always 4-byte RGBA regardless of colorType
          const idx = (outY * outWidth + outX) * 4;
          png.data[idx] = gray; // R
          png.data[idx + 1] = gray; // G
          png.data[idx + 2] = gray; // B
          png.data[idx + 3] = 0xff; // A
        }
      }
    }
  }

  return PNG.sync.write(png);
}
