import type { GrayModel } from '@infobento/core';

/** Options for a render: what the caller wants, where the panel can do it. */
export interface RenderOptions {
  /** Frame depth to draw at. 4 gives 16 levels on a panel with a gray model (or
   *  natively 4-bit); anything else, and panels without either, draw at the
   *  panel's own depth. */
  readonly bitsPerPixel?: 2 | 4;
}

/** Packed grayscale frame buffer, MSB-first (leftmost pixel in the high bits),
 *  rows byte-aligned. 0 = white, all bits set = black. */
export interface FrameBuffer {
  readonly width: number;
  readonly height: number;
  /** 2 = 4 gray levels (4 pixels per byte), 4 = 16 levels (2 pixels per byte). */
  readonly bitsPerPixel: 2 | 4;
  /** The panel's measured levels, when the frame draws through them (see GrayModel). */
  readonly grayModel?: GrayModel;
  readonly data: Uint8Array;
}
