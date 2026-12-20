/** Packed grayscale frame buffer, MSB-first (leftmost pixel in the high bits),
 *  rows byte-aligned. 0 = white, all bits set = black. */
export interface FrameBuffer {
  readonly width: number;
  readonly height: number;
  /** 2 = 4 gray levels (4 pixels per byte), 4 = 16 levels (2 pixels per byte). */
  readonly bitsPerPixel: 2 | 4;
  readonly data: Uint8Array;
}
