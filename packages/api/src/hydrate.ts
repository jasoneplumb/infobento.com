/**
 * Intent: Resolve live box data at device-pull time so a scheduled refresh shows
 *   current values without anyone re-opening the editor (RFC 0001 §2).
 * Context: Called from getDeviceFrameForPull before renderBoth. Box configs are
 *   readonly, so this is an immutable transform — it returns a NEW config with
 *   reconstructed boxes, never mutating in place.
 * Pattern: Injected resolvers (cache + fetchers) keep it unit-testable. A failed
 *   fetch degrades gracefully: data-bearing boxes drop to `undefined` (renderer
 *   placeholder); text-bearing boxes (horoscope/onthisday) keep their last baked
 *   value, since the renderer feeds `config.text` straight into the layout and a
 *   day-old reading beats a blank panel. Quote and onthisday boxes are resolved
 *   together, so no two of them on one frame show the same pick.
 */

import type {
  BentoConfig,
  BentoBox,
  WeatherData,
  ForecastEntry,
  Forecast3DEntry,
  SunData,
  AQIData,
  UVData,
  PollenData,
  StockData,
  StockDuration,
  HolidayData,
  HolidaysBoxConfig,
} from '@infobento/core';
import {
  InMemoryCache,
  fetchWeather as dataFetchWeather,
  fetchUtcOffset as dataFetchUtcOffset,
  fetchForecast as dataFetchForecast,
  fetchForecast3D as dataFetchForecast3D,
  fetchSunTimes as dataFetchSunTimes,
  fetchAirQuality as dataFetchAirQuality,
  fetchUvIndex as dataFetchUvIndex,
  fetchPollen as dataFetchPollen,
  fetchStocks as dataFetchStocks,
  fetchHoroscope as dataFetchHoroscope,
  fetchOnThisDay as dataFetchOnThisDay,
  fetchQuote as dataFetchQuote,
  fetchNextPublicHoliday as dataFetchNextPublicHoliday,
  fetchNextPublicHolidayForLocation as dataFetchNextPublicHolidayForLocation,
  resolveDateOffsets,
  UTC_OFFSET_TTL_MS,
  type Cache,
  type HoroscopeResult,
  type OnThisDayResult,
  type QuoteResult,
} from '@infobento/data';

export interface HydrateDeps {
  readonly cache: Cache;
  readonly fetchWeather: (location: string, unit: 'F' | 'C') => Promise<WeatherData | null>;
  readonly fetchUtcOffset: (location: string) => Promise<number | null>;
  readonly fetchForecast: (
    location: string,
    hours: number,
  ) => Promise<readonly ForecastEntry[] | null>;
  readonly fetchForecast3D: (
    location: string,
    days: number,
  ) => Promise<readonly Forecast3DEntry[] | null>;
  readonly fetchSunTimes: (location: string) => Promise<SunData | null>;
  readonly fetchAirQuality: (location: string) => Promise<AQIData | null>;
  readonly fetchUvIndex: (location: string) => Promise<UVData | null>;
  readonly fetchPollen: (location: string) => Promise<PollenData | null>;
  readonly fetchStocks: (symbol: string, duration: StockDuration) => Promise<StockData | null>;
  readonly fetchHoroscope: (sign: string) => Promise<HoroscopeResult | null>;
  readonly fetchOnThisDay: (category: string) => Promise<OnThisDayResult | null>;
  readonly fetchQuote: (tags: string) => Promise<QuoteResult | null>;
  readonly fetchNextPublicHoliday: (countryCode: string) => Promise<HolidayData | null>;
  readonly fetchNextPublicHolidayForLocation: (location: string) => Promise<HolidayData | null>;
}

// Per-provider freshness ceilings (RFC 0001 §3). Each is scaled down to the
// device's configured pull interval by effectiveTtlMs (#193) so "Refresh every
// 15 min" actually shows different content every 15 min — while the shared
// single-flight cache still collapses the wake-herd of devices in one
// city/sign/symbol into a single upstream call per window. The editor-facing
// /api/box-data route (#287) caches at these base ceilings too.
export const WEATHER_TTL_MS = 30 * 60 * 1000;
export const FORECAST_TTL_MS = 30 * 60 * 1000;
export const FORECAST3D_TTL_MS = 3 * 60 * 60 * 1000;
export const SUN_TTL_MS = 6 * 60 * 60 * 1000;
export const AQI_TTL_MS = 30 * 60 * 1000;
export const UV_TTL_MS = 30 * 60 * 1000;
// Pollen is a daily-resolution forecast upstream; a tighter TTL would just
// re-fetch identical numbers.
export const POLLEN_TTL_MS = 3 * 60 * 60 * 1000;
const STOCKS_TTL_MS = 15 * 60 * 1000;
const HOROSCOPE_TTL_MS = 6 * 60 * 60 * 1000;
const ONTHISDAY_TTL_MS = 6 * 60 * 60 * 1000;
const QUOTE_TTL_MS = 6 * 60 * 60 * 1000;
// Holidays are stable within a day; re-fetching sooner would return identical
// data until the holiday passes and the provider's next entry advances.
export const HOLIDAYS_TTL_MS = 12 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
// Floor under the scaled TTLs: the bench/testing cadences (down to a 15 s pull
// interval) must not translate into upstream calls at that rate.
const MIN_UPSTREAM_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Scale a provider's base TTL to the device's configured refresh interval
 * (#193): content refetches as often as the user asked to refresh, but never
 * more often than the floor, and never less often than the base ceiling.
 * The cache only fetches on access, so slow cadences (interval > base) keep
 * today's behavior — fresh content at every pull, one upstream call per pull.
 */
export function effectiveTtlMs(baseTtlMs: number, refreshesPerDay: number | undefined): number {
  // Number.isFinite also rejects NaN, which `<= 0` alone would let through.
  if (refreshesPerDay === undefined || !Number.isFinite(refreshesPerDay) || refreshesPerDay <= 0) {
    return baseTtlMs;
  }
  const pullIntervalMs = DAY_MS / refreshesPerDay;
  return Math.min(baseTtlMs, Math.max(pullIntervalMs, MIN_UPSTREAM_INTERVAL_MS));
}

// Bound each upstream call well under the firmware's HTTP timeout, so a hung
// provider yields a placeholder frame instead of hanging the pull (RFC §6).
export const PROVIDER_TIMEOUT_MS = 8000;

/** Reject `work` if it doesn't settle within `ms`. Clears the timer either way. */
export function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${String(ms)}ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Resolve a provider value through the shared cache, returning `undefined` on any
 * failure (timeout, null result, or thrown error) so callers can apply the box's
 * own degradation policy. A `null` result throws inside the fetcher so it isn't
 * stored — the next pull retries rather than serving a miss for the whole TTL.
 */
function resolveCached<T>(
  deps: HydrateDeps,
  key: string,
  ttlMs: number,
  label: string,
  fetcher: () => Promise<T | null>,
): Promise<T | undefined> {
  return deps.cache
    .get<T>(
      key,
      async () => {
        try {
          const data = await withTimeout(fetcher(), PROVIDER_TIMEOUT_MS, label);
          if (data === null) throw new Error(`${label}: provider returned no data`);
          return data;
        } catch (err) {
          // Logged here (the single-flight fetcher runs once per key), so a
          // provider outage vs. a fetcher bug stays distinguishable without one
          // line per concurrent waiter. Waiters degrade via the catch below.
          console.warn(`hydrate: fetch failed for ${label}:`, err);
          throw err;
        }
      },
      { ttlMs },
    )
    .catch(() => undefined);
}

/**
 * Walk the config's boxes and replace each live box's data with a freshly
 * resolved value. **Always replace, never fill-absent** — persisted config_json
 * holds params only; any baked data is a discardable seed (RFC 0001 §2).
 */
export async function hydrateConfig(config: BentoConfig, deps: HydrateDeps): Promise<BentoConfig> {
  const ttlOf = (baseTtlMs: number): number => effectiveTtlMs(baseTtlMs, config.refreshesPerDay);
  const [live, picked] = await Promise.all([
    Promise.all(config.boxes.map((box) => hydrateBox(box, deps, ttlOf))),
    hydratePicks(config.boxes, deps, ttlOf),
  ]);
  const boxes = live.map((box, i) => picked[i] ?? box);
  return {
    ...config,
    boxes: await resolveDateOffsets(boxes, (city) => offsetForCity(city, deps)),
  };
}

/**
 * What a holidays box asks the provider for: its location (#358), else the
 * legacy country code of a config stored before locations; null when neither
 * is set. Location keys follow /api/box-data's scheme (`holidays:<normalized,
 * lowercased location>`), so spellings that differ only in case or spacing
 * share one entry. Legacy keys stay uppercase, so a location spelled "gb"
 * never collides with the code "GB" in this cache.
 */
function holidaysTarget(
  config: HolidaysBoxConfig,
  deps: HydrateDeps,
): {
  readonly key: string;
  readonly label: string;
  readonly fetch: () => Promise<HolidayData | null>;
} | null {
  // Normalized exactly as the route's parseLocation does.
  const city = (config.city ?? '').trim().replace(/\s+/g, ' ');
  if (city) {
    return {
      key: `holidays:${city.toLowerCase()}`,
      label: `holidays "${city}"`,
      fetch: () => deps.fetchNextPublicHolidayForLocation(city),
    };
  }
  const code = (config.countryCode ?? '').trim().toUpperCase();
  if (code) {
    return {
      key: `holidays:${code}`,
      label: `holidays "${code}"`,
      fetch: () => deps.fetchNextPublicHoliday(code),
    };
  }
  return null;
}

/** Resolve a city's UTC offset through the shared cache (undefined on failure). */
function offsetForCity(city: string, deps: HydrateDeps): Promise<number | undefined> {
  return resolveCached<number>(
    deps,
    // Normalized like the /api/box-data route's key, so both agree per city.
    `utcoffset:${city.trim().replace(/\s+/g, ' ').toLowerCase()}`,
    // Deliberately NOT scaled by the refresh interval: it's location metadata
    // (not content the user expects to rotate) on the rate-limited Nominatim path.
    UTC_OFFSET_TTL_MS,
    `utcoffset "${city}"`,
    () => deps.fetchUtcOffset(city),
  );
}

async function hydrateBox(
  box: BentoBox,
  deps: HydrateDeps,
  ttlOf: (baseTtlMs: number) => number,
): Promise<BentoBox> {
  switch (box.type) {
    case 'weather': {
      if (!box.config) return box; // unconfigured → renderer placeholder
      const city = box.config.city.trim();
      // Config carries no per-box unit (the editor uses a global setting); 'F'
      // matches fetchWeather's default. Per-box unit is an RFC open question.
      const data = city
        ? await resolveCached<WeatherData>(
            deps,
            `weather:${city.toLowerCase()}:F`,
            ttlOf(WEATHER_TTL_MS),
            `weather "${city}"`,
            () => deps.fetchWeather(city, 'F'),
          )
        : undefined;
      return { ...box, config: { ...box.config, data } };
    }
    case 'forecast': {
      if (!box.config) return box;
      const city = box.config.city.trim();
      const hours = box.config.hours ?? 3;
      const entries = city
        ? await resolveCached<readonly ForecastEntry[]>(
            deps,
            `forecast:${city.toLowerCase()}:${String(hours)}`,
            ttlOf(FORECAST_TTL_MS),
            `forecast "${city}"`,
            () => deps.fetchForecast(city, hours),
          )
        : undefined;
      return { ...box, config: { ...box.config, entries } };
    }
    case 'forecast3d': {
      if (!box.config) return box;
      const city = box.config.city.trim();
      const days = box.config.days ?? 3;
      const entries = city
        ? await resolveCached<readonly Forecast3DEntry[]>(
            deps,
            `forecast3d:${city.toLowerCase()}:${String(days)}`,
            ttlOf(FORECAST3D_TTL_MS),
            `forecast3d "${city}"`,
            () => deps.fetchForecast3D(city, days),
          )
        : undefined;
      return { ...box, config: { ...box.config, entries } };
    }
    case 'sun': {
      if (!box.config) return box;
      const city = box.config.city.trim();
      const data = city
        ? await resolveCached<SunData>(
            deps,
            `sun:${city.toLowerCase()}`,
            // Not scaled by the refresh interval (like UTC_OFFSET_TTL_MS): sunrise/
            // sunset are stable within a day, so faster pulls would refetch
            // identical data. Review finding on #194.
            SUN_TTL_MS,
            `sun "${city}"`,
            () => deps.fetchSunTimes(city),
          )
        : undefined;
      return { ...box, config: { ...box.config, data } };
    }
    case 'aqi': {
      if (!box.config) return box;
      const city = box.config.city.trim();
      const data = city
        ? await resolveCached<AQIData>(
            deps,
            `aqi:${city.toLowerCase()}`,
            ttlOf(AQI_TTL_MS),
            `aqi "${city}"`,
            () => deps.fetchAirQuality(city),
          )
        : undefined;
      return { ...box, config: { ...box.config, data } };
    }
    case 'uv': {
      if (!box.config) return box;
      const city = box.config.city.trim();
      const data = city
        ? await resolveCached<UVData>(
            deps,
            `uv:${city.toLowerCase()}`,
            ttlOf(UV_TTL_MS),
            `uv "${city}"`,
            () => deps.fetchUvIndex(city),
          )
        : undefined;
      return { ...box, config: { ...box.config, data } };
    }
    case 'pollen': {
      if (!box.config) return box;
      const city = box.config.city.trim();
      const data = city
        ? await resolveCached<PollenData>(
            deps,
            `pollen:${city.toLowerCase()}`,
            ttlOf(POLLEN_TTL_MS),
            `pollen "${city}"`,
            () => deps.fetchPollen(city),
          )
        : undefined;
      return { ...box, config: { ...box.config, data } };
    }
    case 'stocks': {
      if (!box.config) return box;
      const symbol = box.config.symbol.trim();
      const duration = box.config.duration ?? '1d';
      const data = symbol
        ? await resolveCached<StockData>(
            deps,
            `stocks:${symbol.toUpperCase()}:${duration}`,
            ttlOf(STOCKS_TTL_MS),
            `stocks "${symbol}"`,
            () => deps.fetchStocks(symbol, duration),
          )
        : undefined;
      return { ...box, config: { ...box.config, data } };
    }
    case 'horoscope': {
      if (!box.config) return box;
      const sign = box.config.sign.trim().toLowerCase();
      if (!sign) return box;
      const res = await resolveCached<HoroscopeResult>(
        deps,
        `horoscope:${sign}`,
        ttlOf(HOROSCOPE_TTL_MS),
        `horoscope "${sign}"`,
        () => deps.fetchHoroscope(sign),
      );
      // Keep the baked reading on failure — `text` is required and feeds straight
      // into the renderer; a day-old reading beats a blank box.
      if (!res) return box;
      return { ...box, config: { ...box.config, text: res.text, date: res.date } };
    }
    case 'holidays': {
      if (!box.config) return box;
      const target = holidaysTarget(box.config, deps);
      const data = target
        ? await resolveCached<HolidayData>(
            deps,
            target.key,
            // Not scaled by refresh interval: holiday data changes at most once
            // per day when a holiday passes. A 12h TTL already refreshes twice
            // daily without hammering the upstream.
            HOLIDAYS_TTL_MS,
            target.label,
            target.fetch,
          )
        : undefined;
      return { ...box, config: { ...box.config, data } };
    }
    default:
      // Non-live boxes (text/qr/date/moon/countdown/progress) hold
      // user-authored or clock-derived content — nothing to re-fetch.
      // Quote and onthisday boxes are handled by hydratePicks.
      return box;
  }
}

/** Rounds of drawing before settling for fewer distinct picks than asked for. */
const MAX_DRAW_ROUNDS = 3;

/** Time for all rounds, inside the provider timeout: a slow round then costs
 *  picks, not the whole set the earlier rounds drew. */
const DRAW_BUDGET_MS = PROVIDER_TIMEOUT_MS - 1000;

/**
 * Draw up to `count` picks with different texts from a random provider. A small
 * pool (a rare tag) can yield fewer; `null` when nothing could be drawn.
 */
async function drawDistinct<T extends { readonly text: string }>(
  count: number,
  draw: () => Promise<T | null>,
): Promise<readonly T[] | null> {
  const deadline = Date.now() + DRAW_BUDGET_MS;
  // A draw that fails or runs out of time is a miss, like a null result.
  const drawInTime = (): Promise<T | null> =>
    withTimeout(draw(), Math.max(0, deadline - Date.now()), 'draw').catch(() => null);
  const picks = new Map<string, T>();
  for (
    let round = 0;
    round < MAX_DRAW_ROUNDS && picks.size < count && Date.now() < deadline;
    round++
  ) {
    const drawn = await Promise.all(Array.from({ length: count - picks.size }, drawInTime));
    for (const pick of drawn) if (pick) picks.set(pick.text, pick);
    // Providers return null on failure, so a round of misses means stop asking.
    if (drawn.every((pick) => pick === null)) break;
  }
  return picks.size > 0 ? [...picks.values()] : null;
}

/** One possible content for a pick box: its text, and the box showing it. */
interface Candidate {
  readonly text: string;
  readonly box: BentoBox;
}

/**
 * Draw `count` distinct picks through the shared cache (one entry per filter and
 * count, so the wake-herd still collapses) and show each in a copy of the box.
 * Keys are namespaced `picks:` because they hold a list, not one provider result.
 */
async function drawCandidates<T extends { readonly text: string }>(
  deps: HydrateDeps,
  filterKey: string,
  count: number,
  ttlMs: number,
  label: string,
  draw: () => Promise<T | null>,
  show: (pick: T) => BentoBox,
): Promise<readonly Candidate[]> {
  const picks = await resolveCached<readonly T[]>(
    deps,
    `picks:${filterKey}${count > 1 ? `#${String(count)}` : ''}`,
    ttlMs,
    label,
    () => drawDistinct(count, draw),
  );
  return (picks ?? []).map((pick) => ({ text: pick.text, box: show(pick) }));
}

/**
 * The picks a quote or onthisday box can choose from; empty for other types and
 * on fetch failure. `count` is how many boxes of this type share the frame, so a
 * filter draws enough picks for every one of them: boxes on different filters
 * stay apart too, at the cost of `count` draws per filter (up to
 * MAX_DRAW_ROUNDS × `count` when draws repeat).
 */
function candidatesFor(
  box: BentoBox,
  count: number,
  deps: HydrateDeps,
  ttlOf: (baseTtlMs: number) => number,
): Promise<readonly Candidate[]> {
  if (box.type === 'quote' && box.config) {
    const { config } = box;
    // Always-random (per product decision): the baked text is a discardable
    // seed re-fetched with the persisted tag filter on every pull.
    const tags = config.tags ?? '';
    return drawCandidates<QuoteResult>(
      deps,
      `quote:${tags.toLowerCase()}`,
      count,
      ttlOf(QUOTE_TTL_MS),
      `quote "${tags || 'any'}"`,
      () => deps.fetchQuote(tags),
      ({ text, author }) => ({ ...box, config: { ...config, text, author } }),
    );
  }

  if (box.type === 'onthisday' && box.config) {
    const { config } = box;
    // `category` is the user's request param (events/births/.../all); preserve
    // it — only the entry text + year are refreshed, never the request itself.
    const category = config.category ?? 'events';
    return drawCandidates<OnThisDayResult>(
      deps,
      `onthisday:${category}`,
      count,
      ttlOf(ONTHISDAY_TTL_MS),
      `onthisday "${category}"`,
      () => deps.fetchOnThisDay(category),
      ({ text, year }) => ({ ...box, config: { ...config, text, year } }),
    );
  }

  return Promise.resolve([]);
}

/**
 * Give each quote and onthisday box its own pick, in layout order. An entry is
 * `undefined` for other boxes, and where no unused pick is available — the box
 * then keeps its baked text, which the renderer requires.
 */
async function hydratePicks(
  boxes: readonly BentoBox[],
  deps: HydrateDeps,
  ttlOf: (baseTtlMs: number) => number,
): Promise<readonly (BentoBox | undefined)[]> {
  const countOf = (type: BentoBox['type']): number => boxes.filter((b) => b.type === type).length;
  const candidates = await Promise.all(
    boxes.map((box) => candidatesFor(box, countOf(box.type), deps, ttlOf)),
  );
  // Used texts are tracked per box type: a quote and an event can't clash.
  const used = new Set<string>();
  return boxes.map((box, i) => {
    const pick = candidates[i]?.find((c) => !used.has(`${box.type}:${c.text}`));
    if (!pick) return undefined;
    used.add(`${box.type}:${pick.text}`);
    return pick.box;
  });
}

let sharedCache: Cache | undefined;

/**
 * Production hydration deps: a process-shared in-memory cache (so 1,000 devices
 * in one city make one upstream call per window) + the real @infobento/data
 * fetchers. The geo/forecast fetchers take a global 'F' unit to match the
 * editor's current single-unit behavior.
 */
export function defaultHydrateDeps(): HydrateDeps {
  sharedCache ??= new InMemoryCache();
  return {
    cache: sharedCache,
    fetchWeather: dataFetchWeather,
    fetchUtcOffset: dataFetchUtcOffset,
    fetchForecast: (location, hours) => dataFetchForecast(location, hours, 'F'),
    fetchForecast3D: (location, days) => dataFetchForecast3D(location, days, 'F'),
    fetchSunTimes: dataFetchSunTimes,
    fetchAirQuality: dataFetchAirQuality,
    fetchUvIndex: dataFetchUvIndex,
    fetchPollen: dataFetchPollen,
    fetchStocks: dataFetchStocks,
    fetchHoroscope: dataFetchHoroscope,
    fetchOnThisDay: dataFetchOnThisDay,
    fetchQuote: (tags) => dataFetchQuote({ tags }),
    fetchNextPublicHoliday: dataFetchNextPublicHoliday,
    fetchNextPublicHolidayForLocation: dataFetchNextPublicHolidayForLocation,
  };
}
