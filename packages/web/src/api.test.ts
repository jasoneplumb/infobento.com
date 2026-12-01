import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchAirQuality,
  fetchForecast,
  fetchForecast3D,
  fetchNextPublicHoliday,
  fetchPollen,
  fetchSunTimes,
  fetchUvIndex,
  fetchWeather,
  lookupUtcOffset,
  OFFSET_LOOKUP_SETTLE_MS,
  _resetUtcOffsetCacheForTesting,
} from './api';

function stubFetch(body: unknown, init: ResponseInit = {}): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async () => new Response(JSON.stringify(body), init));
  vi.stubGlobal('fetch', mock);
  return mock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('editor box-data helpers (#287)', () => {
  it('request only the same-origin /api/box-data route, never a third-party host', async () => {
    const mock = stubFetch({ data: null });
    await fetchWeather('Portland, OR', 'C');
    await fetchForecast('Portland', 6, 'F');
    await fetchForecast3D('Portland', 5, 'C');
    await fetchSunTimes('Portland');
    await fetchAirQuality('Portland');
    await fetchUvIndex('Portland');
    await fetchPollen('Berlin');
    await fetchNextPublicHoliday(' gb ');

    const urls = mock.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(urls).toEqual([
      '/api/box-data/weather?location=Portland%2C+OR&unit=C',
      '/api/box-data/forecast?location=Portland&hours=6&unit=F',
      '/api/box-data/forecast3d?location=Portland&days=5&unit=C',
      '/api/box-data/sun?location=Portland',
      '/api/box-data/aqi?location=Portland',
      '/api/box-data/uv?location=Portland',
      '/api/box-data/pollen?location=Berlin',
      '/api/box-data/holidays?country=GB',
    ]);
  });

  it('unwraps the { data } envelope', async () => {
    const sun = { sunrise: '06:12', sunset: '20:01', dayLength: '13h 49m' };
    stubFetch({ data: sun });
    expect(await fetchSunTimes('Portland')).toEqual(sun);
  });

  it('returns null on a non-2xx response or a network error', async () => {
    stubFetch({ data: null, error: 'rate_limited' }, { status: 429 });
    expect(await fetchUvIndex('Portland')).toBeNull();

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('NetworkError')));
    expect(await fetchUvIndex('Portland')).toBeNull();
  });

  it('skips the request entirely for an empty location or a malformed country', async () => {
    const mock = stubFetch({ data: null });
    expect(await fetchWeather('   ')).toBeNull();
    expect(await fetchNextPublicHoliday('')).toBeNull();
    expect(await fetchNextPublicHoliday('GBR')).toBeNull();
    expect(mock).not.toHaveBeenCalled();
  });
});

// #310: the preview resolves date offsets per render, including per keystroke.
describe('lookupUtcOffset', () => {
  afterEach(() => {
    vi.useRealTimers();
    _resetUtcOffsetCacheForTesting();
  });

  it('sends no request for an already-aborted signal', async () => {
    vi.useFakeTimers();
    const mock = stubFetch({ data: { utcOffsetSeconds: -28800 } });
    const controller = new AbortController();
    controller.abort();
    await expect(lookupUtcOffset('Portland', controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    await vi.advanceTimersByTimeAsync(OFFSET_LOOKUP_SETTLE_MS);
    expect(mock).not.toHaveBeenCalled();
  });

  it('rejects a caller that aborts while joined to an in-flight request', async () => {
    let finish: (res: Response) => void = () => undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>((resolve) => (finish = resolve))),
    );
    const first = lookupUtcOffset('Bend, Oregon');
    const controller = new AbortController();
    const joined = lookupUtcOffset('Bend, Oregon', controller.signal);
    controller.abort();
    await expect(joined).rejects.toMatchObject({ name: 'AbortError' });
    finish(new Response(JSON.stringify({ data: { utcOffsetSeconds: -28800 } })));
    await expect(first).resolves.toBe(-28800);
  });

  it('sends no request when the render is superseded during the settle wait', async () => {
    vi.useFakeTimers();
    const mock = stubFetch({ data: { utcOffsetSeconds: -28800 } });
    const controller = new AbortController();
    const result = lookupUtcOffset('Portl', controller.signal);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(OFFSET_LOOKUP_SETTLE_MS);
    expect(mock).not.toHaveBeenCalled();
  });

  it('fetches once after the settle wait, then serves spacing variants from cache', async () => {
    vi.useFakeTimers();
    const mock = stubFetch({ data: { utcOffsetSeconds: -28800 } });
    const first = lookupUtcOffset('  Salem,   Oregon ', new AbortController().signal);
    await vi.advanceTimersByTimeAsync(OFFSET_LOOKUP_SETTLE_MS);
    await expect(first).resolves.toBe(-28800);
    await expect(lookupUtcOffset('salem, oregon', new AbortController().signal)).resolves.toBe(
      -28800,
    );
    expect(mock).toHaveBeenCalledTimes(1);
    expect(String(mock.mock.calls[0]?.[0])).toBe(
      '/api/box-data/utcoffset?location=Salem%2C+Oregon',
    );
  });

  it('does not cache a failed lookup', async () => {
    const mock = stubFetch({ data: null });
    await expect(lookupUtcOffset('Atlantis')).resolves.toBeUndefined();
    await expect(lookupUtcOffset('Atlantis')).resolves.toBeUndefined();
    expect(mock).toHaveBeenCalledTimes(2);
  });
});
