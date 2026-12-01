/**
 * Intent: Give every date box the UTC offset it should render in, so it shows
 *         the *local* date rather than the server's UTC clock (#166, #168, #310).
 * Context: The single implementation of the date-offset precedence. Device
 *          hydration (api hydrate.ts) and the editor preview (web preview.ts)
 *          both call it, so the preview always shows the date the device will.
 * Pattern: Pure: the caller injects `lookup` (city → offset) with its own
 *          caching; an immutable transform that returns new boxes.
 */

import type { BentoBox, DateData } from '@infobento/core';

/**
 * How long a city's resolved UTC offset may be cached. Stable across a pull
 * cycle, short enough to pick up a DST change. Shared by device hydration, the
 * /api/box-data route and the editor's in-browser cache so they cannot drift.
 */
export const UTC_OFFSET_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Resolve a city's offset from UTC in seconds; `undefined` on any failure.
 * Reject only to abandon the whole resolution (e.g. a superseded preview
 * render): a rejection fails every date box that awaits it, by design.
 */
export type UtcOffsetLookup = (city: string) => Promise<number | undefined>;

/** First non-empty city on a location-bearing box, if any — the source for a
 *  date box's timezone when there's no weather box to piggyback on. */
function firstLocatedCity(boxes: readonly BentoBox[]): string | undefined {
  for (const box of boxes) {
    if (
      box.type === 'weather' ||
      box.type === 'forecast' ||
      box.type === 'forecast3d' ||
      box.type === 'sun' ||
      box.type === 'aqi' ||
      box.type === 'uv' ||
      box.type === 'pollen'
    ) {
      const city = box.config?.city.trim();
      if (city) return city;
    }
  }
  return undefined;
}

/**
 * Device-wide fallback offset for date boxes that carry no location of their
 * own: prefer a weather box's offset (already fetched, zero extra calls), else
 * one lookup from the first located box's city. Undefined when there's no
 * location anywhere. The weather offset is only as fresh as the weather data
 * it came with (30 min at hydration; the editor's copy can be older).
 */
async function deriveSharedOffset(
  boxes: readonly BentoBox[],
  lookup: UtcOffsetLookup,
): Promise<number | undefined> {
  for (const box of boxes) {
    if (box.type === 'weather' && box.config?.data?.utcOffsetSeconds !== undefined) {
      return box.config.data.utcOffsetSeconds;
    }
  }
  const city = firstLocatedCity(boxes);
  return city ? lookup(city) : undefined;
}

/**
 * Precedence per date box: its own configured location → a device-wide
 * fallback (weather box, else first located box) → left untouched, where the
 * renderer falls back to server time. The fallback is resolved at most once,
 * and only if some date box needs it.
 */
export async function resolveDateOffsets(
  boxes: readonly BentoBox[],
  lookup: UtcOffsetLookup,
): Promise<BentoBox[]> {
  if (!boxes.some((box) => box.type === 'date')) return [...boxes];

  let shared: Promise<number | undefined> | undefined;
  const sharedOffset = (): Promise<number | undefined> =>
    (shared ??= deriveSharedOffset(boxes, lookup));

  return Promise.all(
    boxes.map(async (box) => {
      if (box.type !== 'date') return box;
      const ownCity = box.config?.city?.trim();
      let offset = ownCity ? await lookup(ownCity) : undefined;
      offset ??= await sharedOffset();
      if (offset === undefined) return box;
      const data: DateData = { utcOffsetSeconds: offset };
      return { ...box, config: { ...(box.config ?? { type: 'date' }), data } };
    }),
  );
}
