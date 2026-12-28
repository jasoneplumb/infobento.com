import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { geocode, __setNominatimQueue } from './geocode.js';
import { RateLimitedQueue } from './nominatim-queue.js';

function mockFetchOnce(ok: boolean, body: unknown): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok, json: async () => body }) as unknown as Response),
  );
}

beforeEach(() => {
  // Zero-interval queue so tests don't wait a real second between calls.
  __setNominatimQueue(new RateLimitedQueue(0));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('geocode', () => {
  it('resolves a location to coordinates', async () => {
    mockFetchOnce(true, [{ lat: '45.52', lon: '-122.68', display_name: 'Portland, OR' }]);
    const result = await geocode('Portland');
    expect(result).toEqual({
      latitude: 45.52,
      longitude: -122.68,
      displayName: 'Portland, OR',
      countryCode: null,
    });
  });

  it('returns the uppercased country code from the address details', async () => {
    mockFetchOnce(true, [
      { lat: '51.5', lon: '-0.12', display_name: 'London', address: { country_code: 'gb' } },
    ]);
    expect(await geocode('London')).toMatchObject({ countryCode: 'GB' });
  });

  it('requests address details, which carry the country code', async () => {
    const spy = vi.fn(async () => ({ ok: true, json: async () => [] }) as unknown as Response);
    vi.stubGlobal('fetch', spy);
    await geocode('London');
    expect((spy.mock.calls[0] as unknown as string[])[0]).toContain('&addressdetails=1');
  });

  it('returns null for an empty query without fetching', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    expect(await geocode('   ')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns null on a non-ok response', async () => {
    mockFetchOnce(false, null);
    expect(await geocode('Portland')).toBeNull();
  });

  it('returns null when no result is found', async () => {
    mockFetchOnce(true, []);
    expect(await geocode('Nowheresville')).toBeNull();
  });

  it('returns null when coordinates are not finite', async () => {
    mockFetchOnce(true, [{ lat: 'abc', lon: 'def', display_name: 'x' }]);
    expect(await geocode('x')).toBeNull();
  });
});
