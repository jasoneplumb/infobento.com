/**
 * Client-side API helpers for the web editor's live previews.
 *
 * Every helper calls a same-origin Hono route, never a third-party host:
 * tracker blocklists (Firefox ETP, content blockers) block providers like
 * Open-Meteo when the browser calls them directly (#183, #287). The routes run
 * the shared @infobento/data fetchers — the same ones device hydration uses —
 * and apply server-side caching plus, for quote/horoscope, bundled fallbacks.
 */

import type {
  AQIData,
  DateData,
  Forecast3DEntry,
  ForecastEntry,
  HolidayData,
  PollenData,
  StockDuration,
  SunData,
  UVData,
  WeatherData,
} from '@infobento/core';
// Proxy-fetcher result shapes are single-sourced in @infobento/data (the API's
// proxy routes return exactly these). Imported for the local annotations below
// and re-exported, so the two packages never drift apart.
import type { QuoteResult, HoroscopeResult, OnThisDayResult, StocksResult } from '@infobento/data';
import { isValidCountryCode, UTC_OFFSET_TTL_MS } from '@infobento/data';

export type { QuoteResult, HoroscopeResult, OnThisDayResult, StocksResult };

// -- Location-based + holiday box data (via /api/box-data) -------------------

/**
 * GET `/api/box-data/:type` and unwrap its `{ data }` envelope. Returns null on
 * a network error, a non-2xx (bad request, rate limit), or when the upstream
 * had nothing — the editor shows one "not found or fetch failed" state for all.
 */
async function fetchBoxData<T>(type: string, params: Record<string, string>): Promise<T | null> {
  try {
    const res = await fetch(`/api/box-data/${type}?${new URLSearchParams(params).toString()}`);
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: T | null };
    return body.data ?? null;
  } catch {
    return null;
  }
}

/** Fetch a location-parameterized box's data; null without a request when empty. */
function fetchForLocation<T>(
  type: string,
  location: string,
  extra: Record<string, string> = {},
): Promise<T | null> {
  const trimmed = location.trim();
  if (!trimmed) return Promise.resolve(null);
  return fetchBoxData<T>(type, { location: trimmed, ...extra });
}

/** Current conditions + today's high/low. */
export function fetchWeather(location: string, unit: 'F' | 'C' = 'F'): Promise<WeatherData | null> {
  return fetchForLocation<WeatherData>('weather', location, { unit });
}

/** The next `hours` hourly forecast entries. */
export function fetchForecast(
  location: string,
  hours = 3,
  unit: 'F' | 'C' = 'F',
): Promise<ForecastEntry[] | null> {
  return fetchForLocation<ForecastEntry[]>('forecast', location, { hours: String(hours), unit });
}

/** The next `days` daily forecast entries (today excluded). */
export function fetchForecast3D(
  location: string,
  days = 3,
  unit: 'F' | 'C' = 'F',
): Promise<Forecast3DEntry[] | null> {
  return fetchForLocation<Forecast3DEntry[]>('forecast3d', location, { days: String(days), unit });
}

/** The location's current UTC offset, so the date box shows its local date. */
export function fetchUtcOffset(location: string): Promise<DateData | null> {
  return fetchForLocation<DateData>('utcoffset', location);
}

// The preview resolves date-box offsets on every render (#310), so memoize per
// city: single-flight, failures not stored (the next render retries), and
// expiring with the server's copy (shared TTL) so a DST change is picked up.
const resolvedOffsets = new Map<string, { readonly at: number; readonly offset: number }>();
const inflightOffsets = new Map<string, Promise<number | undefined>>();

/**
 * How long a render waits before an uncached lookup. Typing a location
 * re-renders per keystroke; without this wait each half-typed city would cost
 * an upstream-bound /api/box-data miss and could trip its per-client limit.
 */
export const OFFSET_LOOKUP_SETTLE_MS = 400;

function cachedOffset(key: string): number | undefined {
  const hit = resolvedOffsets.get(key);
  return hit && Date.now() - hit.at < UTC_OFFSET_TTL_MS ? hit.offset : undefined;
}

const abortError = (): DOMException => new DOMException('superseded', 'AbortError');

/** `work`'s result, or an AbortError as soon as `signal` aborts (`work` itself runs on). */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(abortError());
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Start the lookup for `key`, or join the one already in flight. Never rejects. */
function requestOffset(key: string, location: string): Promise<number | undefined> {
  let pending = inflightOffsets.get(key);
  if (!pending) {
    pending = fetchUtcOffset(location)
      .then((data) => {
        if (!data) return undefined;
        resolvedOffsets.set(key, { at: Date.now(), offset: data.utcOffsetSeconds });
        return data.utcOffsetSeconds;
      })
      .finally(() => inflightOffsets.delete(key));
    inflightOffsets.set(key, pending);
  }
  return pending;
}

/**
 * A city's UTC offset in seconds, cached per session; undefined on failure.
 * With `signal`, the result rejects with an AbortError as soon as `signal`
 * aborts, and an uncached lookup first waits OFFSET_LOOKUP_SETTLE_MS, sending
 * nothing if aborted meanwhile. Once sent, a request is shared by every caller
 * and never cancelled, so a newer render joining it can't get a cancelled result.
 */
export function lookupUtcOffset(city: string, signal?: AbortSignal): Promise<number | undefined> {
  // Normalized like the route's parseLocation, so spacing variants share a key.
  const location = city.trim().replace(/\s+/g, ' ');
  const key = location.toLowerCase();
  const cached = cachedOffset(key);
  if (cached !== undefined) return Promise.resolve(cached);
  if (!signal) return requestOffset(key, location);

  return untilAborted(
    (async (): Promise<number | undefined> => {
      if (!inflightOffsets.has(key)) {
        await new Promise((resolve) => setTimeout(resolve, OFFSET_LOOKUP_SETTLE_MS));
        // Superseded during the wait: the caller already has its AbortError.
        if (signal.aborted) return undefined;
        const settled = cachedOffset(key);
        if (settled !== undefined) return settled;
      }
      return requestOffset(key, location);
    })(),
    signal,
  );
}

/** Test seam: forget every cached and in-flight offset. */
export function _resetUtcOffsetCacheForTesting(): void {
  resolvedOffsets.clear();
  inflightOffsets.clear();
}

/** Today's sunrise, sunset and day length. */
export function fetchSunTimes(location: string): Promise<SunData | null> {
  return fetchForLocation<SunData>('sun', location);
}

/** Current air quality. */
export function fetchAirQuality(location: string): Promise<AQIData | null> {
  return fetchForLocation<AQIData>('aqi', location);
}

/** Current UV index. */
export function fetchUvIndex(location: string): Promise<UVData | null> {
  return fetchForLocation<UVData>('uv', location);
}

/** Current pollen load; null also when the location is outside coverage. */
export function fetchPollen(location: string): Promise<PollenData | null> {
  return fetchForLocation<PollenData>('pollen', location);
}

/** Next public holiday for an ISO 3166-1 alpha-2 country code. */
export function fetchNextPublicHoliday(countryCode: string): Promise<HolidayData | null> {
  const code = countryCode.trim().toUpperCase();
  // Same check the route applies, so a malformed code costs no round trip.
  if (!isValidCountryCode(code)) return Promise.resolve(null);
  return fetchBoxData<HolidayData>('holidays', { country: code });
}

// -- Quote (via Hono API proxy) ---------------------------------------------

/** Max quote length that fits in the box without truncation.
 *  ~3 lines × ~37 chars/line at any scale factor (both scale
 *  proportionally, so the character budget is roughly constant). */
const MAX_QUOTE_LENGTH = 120;

/**
 * Fetch a stock quote via the /api/stocks proxy. Symbol is uppercased
 * server-side. Returns null on network/API failure or no quote data.
 */
export async function fetchStocks(
  symbol: string,
  duration?: StockDuration,
): Promise<StocksResult | null> {
  const trimmed = symbol.trim().toUpperCase();
  if (!trimmed) return null;
  try {
    const params = new URLSearchParams({ symbol: trimmed });
    if (duration) params.set('duration', duration);
    const res = await fetch(`/api/stocks?${params.toString()}`);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      price?: number;
      change?: number;
      changePercent?: number;
    };
    if (data.price == null || data.change == null || data.changePercent == null) return null;
    return {
      price: data.price,
      change: data.change,
      changePercent: data.changePercent,
    };
  } catch {
    return null;
  }
}

/**
 * Fetch a random "On This Day" entry for today's UTC date via the
 * /api/onthisday proxy. `category` is one of events/births/deaths/holidays/all.
 * Returns null on network/API failure or empty pool.
 */
export async function fetchOnThisDay(category?: string): Promise<OnThisDayResult | null> {
  try {
    const params = new URLSearchParams();
    if (category && category.trim()) params.set('category', category.trim());
    const qs = params.toString();
    const res = await fetch(`/api/onthisday${qs ? `?${qs}` : ''}`);
    if (!res.ok) return null;
    const data = (await res.json()) as { text?: string; year?: string; category?: string };
    if (!data.text) return null;
    return { text: data.text, year: data.year ?? '', category: data.category ?? '' };
  } catch {
    return null;
  }
}

/**
 * Fetch a daily horoscope reading for the given zodiac sign via the
 * /api/horoscope proxy. Returns null on network/API failure.
 */
export async function fetchHoroscope(sign: string): Promise<HoroscopeResult | null> {
  const trimmed = sign.trim().toLowerCase();
  if (!trimmed) return null;
  try {
    const res = await fetch(`/api/horoscope?sign=${encodeURIComponent(trimmed)}`);
    if (!res.ok) return null;
    const data = (await res.json()) as { sign?: string; text?: string; date?: string };
    if (!data.text) return null;
    return { sign: data.sign ?? trimmed, text: data.text, date: data.date ?? '' };
  } catch {
    return null;
  }
}

/**
 * Fetch a random quote from the /api/quote proxy endpoint.
 * Optional `tags` (comma-separated) steers selection to topics like
 * "wisdom, happiness". Server enforces maxLength so retry-for-length
 * is unnecessary. Returns null on network/API failure or no match.
 */
export async function fetchQuote(tags?: string): Promise<QuoteResult | null> {
  try {
    const params = new URLSearchParams();
    params.set('maxLength', String(MAX_QUOTE_LENGTH));
    if (tags && tags.trim()) params.set('tags', tags.trim());
    const res = await fetch(`/api/quote?${params.toString()}`);
    if (!res.ok) return null;
    const data = (await res.json()) as { q?: string; a?: string };
    if (!data.q) return null;
    return { text: data.q, author: data.a ?? '' };
  } catch {
    return null;
  }
}
