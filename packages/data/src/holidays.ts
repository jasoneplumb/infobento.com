/**
 * Intent: Next public holiday for a country — or for the country a location is
 *   in — from the Nager.Date API.
 * Context: Free, no API key. ~100 countries. Returns the first entry of
 *   NextPublicHolidays — already future-scoped and sorted ascending. The
 *   location form geocodes first (Nominatim, shared rate-limit queue) and uses
 *   the place's country, so the box is configured like every other regional
 *   box (#358).
 * Pattern: Pure `fetch`; returns null on any failure (HTTP error, empty
 *   array, or malformed payload). Date is stored as-is; the renderer derives
 *   the countdown at draw time so a cached payload never goes stale.
 */

import type { HolidayData } from '@infobento/core';
import { isIsoDateString } from '@infobento/core';
import { geocode } from './geocode.js';
import { IDENTIFYING_HEADERS } from './user-agent.js';

/** ISO 3166-1 alpha-2: exactly two ASCII letters, no URL-significant characters. */
const COUNTRY_CODE_RE = /^[A-Z]{2}$/;

/**
 * Whether `code` (already trimmed and uppercased) has the ISO 3166-1 alpha-2
 * shape. The single definition every caller validates against, so the editor,
 * the API route and this fetcher cannot disagree.
 */
export function isValidCountryCode(code: string): boolean {
  return COUNTRY_CODE_RE.test(code);
}

interface NagerHoliday {
  date: string;
  localName: string;
  name: string;
}

/**
 * Fetch the next public holiday for a country. Returns null when the country
 * code is unrecognised, the request fails, or no upcoming holidays are found.
 */
export async function fetchNextPublicHoliday(countryCode: string): Promise<HolidayData | null> {
  const code = countryCode.trim().toUpperCase();
  // Shape-check here, not only at the callers (the Zod schema, the
  // /api/box-data route): this is the last stop before the URL is built, and
  // anything but two letters could steer the request to a different endpoint
  // on the upstream host.
  if (!isValidCountryCode(code)) return null;

  try {
    // COUNTRY_CODE_RE above is the security guard, not this encode: [A-Z]{2}
    // contains nothing percent-encodable, so the call is a no-op today. Kept as
    // a second line of defence if that pattern is ever widened.
    const res = await fetch(
      `https://date.nager.at/api/v3/NextPublicHolidays/${encodeURIComponent(code)}`,
      { headers: IDENTIFYING_HEADERS },
    );
    if (!res.ok) return null;

    const data = (await res.json()) as unknown;
    if (!Array.isArray(data) || data.length === 0) return null;

    const first = data[0] as NagerHoliday;
    // Fall back to `name` rather than dropping the holiday: an entry with an
    // empty localName would otherwise cache a null for the full 12 h window and
    // show "No data" even though the English name is right there.
    if (!first.date || (!first.localName && !first.name)) return null;
    // Validate the upstream date rather than trusting it, using the same check
    // as HolidayDataSchema so this boundary and the schema cannot drift. A
    // shape-only test would admit "2026-13-99", which parses to Invalid Date
    // and pins the box to a permanent "Today" for the whole 12 h cache window.
    if (!isIsoDateString(first.date)) return null;

    return { name: first.localName || first.name, date: first.date };
  } catch {
    return null;
  }
}

/**
 * Fetch the next public holiday in the country `location` is in ("Portland,
 * OR", "Berlin", "Japan"). Returns null when the location cannot be geocoded,
 * has no country (open sea), or the country has no Nager.Date coverage.
 */
export async function fetchNextPublicHolidayForLocation(
  location: string,
): Promise<HolidayData | null> {
  const place = await geocode(location);
  if (!place?.countryCode) return null;
  return fetchNextPublicHoliday(place.countryCode);
}
