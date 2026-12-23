/**
 * Intent: Display constants and default device profile
 * Context: Imported by layout.ts, index.ts, and downstream packages
 * Pattern: Leaf module — no imports from other core modules (breaks circular deps)
 * Future: Add constants for different device profiles
 */

import type { DeviceProfile } from './types.js';

/** Pixel dimensions of the eInk display.
 *  Source of truth — all renderer/layout/test logic derives from these. */
export const DISPLAY_WIDTH = 920;
export const DISPLAY_HEIGHT = 680;

/** Bytes required to store a packed frame buffer for the given dimensions.
 *  Rows are byte-aligned: 4 pixels per byte at 2 bits, 2 per byte at 4 bits. */
export function frameBufferBytes(
  widthPx: number,
  heightPx: number,
  bitsPerPixel: 2 | 4 = 2,
): number {
  return Math.ceil(widthPx / (8 / bitsPerPixel)) * heightPx;
}

/** Bytes for the default device frame buffer */
export const DEFAULT_FRAME_BYTES = frameBufferBytes(DISPLAY_WIDTH, DISPLAY_HEIGHT);

/** Default device profile for the 5.76" GDEH0576T81 display */
export const DEFAULT_DEVICE: DeviceProfile = {
  widthPx: DISPLAY_WIDTH,
  heightPx: DISPLAY_HEIGHT,
  deviceId: 'infobento-5.76',
};

/** How a panel's native gray levels look, and which level each renderer tone
 *  (white, light gray, dark gray, black) is drawn at when frames use all of them. */
export interface GrayModel {
  /** Darkness of each native level as a share of the white-to-darkest range:
   *  0 for level 0 (white), 1 for the last level, rising in between. */
  readonly darkness: readonly number[];
  /** The native level of each tone, indexed 0 = white ... 3 = black. */
  readonly toneLevels: readonly [number, number, number, number];
}

/** A named display resolution the web simulator can switch between.
 *  `widthPx`/`heightPx` are the native landscape dimensions (long × short).
 *  `widthMm`/`heightMm` are the panel's physical active-area size (same
 *  orientation), so the simulator can render the preview at true physical
 *  size — a lower-resolution 7.5" panel correctly appears larger than a
 *  higher-resolution 5.76" panel. */
export interface DeviceProfilePreset {
  readonly id: string;
  readonly label: string;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly widthMm: number;
  readonly heightMm: number;
  /** Frame buffer depth: 2 = 4 gray levels, 4 = 16 gray levels. */
  readonly bitsPerPixel: 2 | 4;
  /** Measured levels of a panel that can draw 16 of them at a depth of 2 by
   *  default: frames use them only when 4 bits are asked for. */
  readonly grayModel?: GrayModel;
}

/** Display resolutions selectable in the web simulator. Add new panels here —
 *  the simulator's dropdown is generated from this list. */
export const DEVICE_PROFILES: readonly [DeviceProfilePreset, ...DeviceProfilePreset[]] = [
  {
    id: 'seeed-reterminal-e1001',
    label: 'Seeed reTerminal E1001 — 7.5" 800×480',
    widthPx: 800,
    heightPx: 480,
    widthMm: 163.2,
    heightMm: 97.92,
    bitsPerPixel: 2,
    // Measured on the E1001 from a photo of sixteen bars, each located by its own
    // edges: levels 0-15 are 0-12, 14, 17 and 20 frames of black drive in single-frame
    // passes. Darkness is the share of the white-to-level-15 brightness range (photo
    // brightness 193.6 down to 51.5). Light gray is level 2, dark gray level 8, black 15.
    grayModel: {
      darkness: [
        0, 0.186, 0.398, 0.543, 0.644, 0.713, 0.754, 0.79, 0.815, 0.844, 0.873, 0.894, 0.914, 0.942,
        0.973, 1,
      ],
      toneLevels: [0, 2, 8, 15],
    },
  },
  {
    id: 'seeed-reterminal-e1003',
    label: 'Seeed reTerminal E1003 — 10.3" 1872×1404, 16 gray',
    widthPx: 1872,
    heightPx: 1404,
    widthMm: 209.66,
    heightMm: 157.25,
    bitsPerPixel: 4,
  },
  {
    id: 'gdeh0576-920x680',
    label: 'Good Display GDEH0576T81 — 5.76" 920×680 (deferred)',
    widthPx: 920,
    heightPx: 680,
    widthMm: 117.7,
    heightMm: 87.0,
    bitsPerPixel: 2,
  },
];

/** Default simulator profile — the panel currently being prototyped on. */
export const DEFAULT_PROFILE_ID = 'seeed-reterminal-e1001';

/** Left-box width fraction for a split pair, from `splitRatio` (left-side %,
 *  default 50). Clamped to 0.2–0.8 so neither side of the divider collapses. */
export function splitLeftFraction(splitRatio?: number): number {
  const pct = splitRatio ?? 50;
  return Math.min(0.8, Math.max(0.2, pct / 100));
}
