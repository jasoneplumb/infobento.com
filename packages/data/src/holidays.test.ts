import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fetchNextPublicHoliday, fetchNextPublicHolidayForLocation } from './holidays.js';
import { __setNominatimQueue, NOMINATIM_MIN_INTERVAL_MS } from './geocode.js';
import { RateLimitedQueue } from './nominatim-queue.js';

function mockFetch(body: unknown, ok = true): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok, json: async () => body }) as unknown as Response),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchNextPublicHoliday', () => {
  it('returns the name and date of the first upcoming holiday', async () => {
    mockFetch([
      {
        date: '2026-08-31',
        localName: 'Summer Bank Holiday',
        name: 'Summer Bank Holiday',
        countryCode: 'GB',
      },
    ]);
    expect(await fetchNextPublicHoliday('GB')).toEqual({
      name: 'Summer Bank Holiday',
      date: '2026-08-31',
    });
  });

  it('uses localName, not name, so country-specific labels are preserved', async () => {
    mockFetch([
      { date: '2026-12-25', localName: 'Weihnachtstag', name: 'Christmas Day', countryCode: 'DE' },
    ]);
    expect(await fetchNextPublicHoliday('DE')).toMatchObject({ name: 'Weihnachtstag' });
  });

  it('uppercases the country code before fetching', async () => {
    const spy = vi.fn(
      async () =>
        ({
          ok: true,
          json: async () => [
            { date: '2026-12-25', localName: 'Christmas Day', name: 'Christmas Day' },
          ],
        }) as unknown as Response,
    );
    vi.stubGlobal('fetch', spy);
    await fetchNextPublicHoliday('gb');
    expect((spy.mock.calls[0] as string[])[0]).toContain('/GB');
  });

  // The provider responds with a 200 and an empty array when the country code is
  // valid but has no upcoming holidays in the window (rare but possible). The box
  // should degrade to null, not throw.
  it('returns null for a 200-with-empty-array payload', async () => {
    mockFetch([]);
    expect(await fetchNextPublicHoliday('GB')).toBeNull();
  });

  it('returns null on an HTTP error response', async () => {
    mockFetch(null, false);
    expect(await fetchNextPublicHoliday('XX')).toBeNull();
  });

  it('returns null when the payload is not an array', async () => {
    mockFetch({ error: 'Country not found' });
    expect(await fetchNextPublicHoliday('ZZ')).toBeNull();
  });

  // An entry with an empty localName would otherwise be dropped, caching a null
  // for the whole 12 h window and showing "No data" despite a usable name.
  it('falls back to the English name when localName is empty', async () => {
    mockFetch([{ date: '2026-12-25', localName: '', name: 'Christmas Day' }]);
    expect(await fetchNextPublicHoliday('GB')).toEqual({
      name: 'Christmas Day',
      date: '2026-12-25',
    });
  });

  it('returns null when both localName and name are empty', async () => {
    mockFetch([{ date: '2026-12-25', localName: '', name: '' }]);
    expect(await fetchNextPublicHoliday('GB')).toBeNull();
  });

  it('returns null when the first entry lacks a date', async () => {
    mockFetch([{ localName: 'Mystery Holiday', name: 'Mystery Holiday' }]);
    expect(await fetchNextPublicHoliday('GB')).toBeNull();
  });

  it('returns null for an empty country code', async () => {
    expect(await fetchNextPublicHoliday('')).toBeNull();
    expect(await fetchNextPublicHoliday('  ')).toBeNull();
  });

  // The code reaching this function is not always schema-checked: on the
  // location path (#358) it is whatever Nominatim's response says, so the
  // URL-safety check has to live here. A code containing path characters would
  // otherwise be interpolated verbatim and reach a different endpoint on
  // date.nager.at.
  it.each(['GB/../../v2/Other', 'GB/', '../etc/passwd', 'GB?x=1', 'G.B', 'G', 'GBR', 'G1', 'G B'])(
    'refuses to fetch with the unsafe country code %o',
    async (bad) => {
      const spy = vi.fn();
      vi.stubGlobal('fetch', spy);
      expect(await fetchNextPublicHoliday(bad)).toBeNull();
      expect(spy).not.toHaveBeenCalled();
    },
  );

  // The upstream date is stored verbatim and must satisfy HolidayDataSchema,
  // so a non-ISO value has to be rejected here rather than surfacing later as
  // a silent 0-day countdown plus a Zod failure on the next config write.
  it.each(['2026-13-99', '2026-02-30', '2026-00-10'])(
    'returns null for the ISO-shaped but non-calendar upstream date %o',
    async (date) => {
      mockFetch([{ date, localName: 'Christmas', name: 'Christmas' }]);
      expect(await fetchNextPublicHoliday('GB')).toBeNull();
    },
  );

  it.each(['25-12-2026', '2026/12/25', 'not-a-date', '2026-12-25T00:00:00Z'])(
    'returns null when the upstream date is %o',
    async (date) => {
      mockFetch([{ date, localName: 'Christmas', name: 'Christmas' }]);
      expect(await fetchNextPublicHoliday('GB')).toBeNull();
    },
  );

  it('builds the request URL from the two-letter code only', async () => {
    const spy = vi.fn(
      async () =>
        ({
          ok: true,
          json: async () => [{ date: '2026-12-25', localName: 'Christmas', name: 'Christmas' }],
        }) as unknown as Response,
    );
    vi.stubGlobal('fetch', spy);
    await fetchNextPublicHoliday('gb');
    expect((spy.mock.calls[0] as string[])[0]).toBe(
      'https://date.nager.at/api/v3/NextPublicHolidays/GB',
    );
  });
});

describe('fetchNextPublicHolidayForLocation', () => {
  beforeEach(() => {
    // Zero-interval queue so tests don't wait a real second between geocodes.
    __setNominatimQueue(new RateLimitedQueue(0));
  });

  afterEach(() => {
    // Restore the real pacing so nothing later in the file inherits the stub.
    __setNominatimQueue(new RateLimitedQueue(NOMINATIM_MIN_INTERVAL_MS));
  });

  /** Answer Nominatim with `place` and Nager.Date with `holidays`, by host. */
  function mockUpstreams(place: unknown, holidays: unknown = []): ReturnType<typeof vi.fn> {
    const spy = vi.fn(
      async (url: string) =>
        ({
          ok: true,
          json: async () => (url.includes('nominatim') ? place : holidays),
        }) as unknown as Response,
    );
    vi.stubGlobal('fetch', spy);
    return spy;
  }

  it("fetches the holidays of the location's country", async () => {
    const spy = mockUpstreams(
      [{ lat: '52.5', lon: '13.4', display_name: 'Berlin', address: { country_code: 'de' } }],
      [{ date: '2026-12-25', localName: 'Weihnachtstag', name: 'Christmas Day' }],
    );
    expect(await fetchNextPublicHolidayForLocation('Berlin')).toEqual({
      name: 'Weihnachtstag',
      date: '2026-12-25',
    });
    expect((spy.mock.calls[1] as string[])[0]).toBe(
      'https://date.nager.at/api/v3/NextPublicHolidays/DE',
    );
  });

  it('returns null without asking Nager.Date when the location is not found', async () => {
    const spy = mockUpstreams([]);
    expect(await fetchNextPublicHolidayForLocation('Nowheresville')).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('returns null without asking Nager.Date when the place has no country', async () => {
    const spy = mockUpstreams([{ lat: '0', lon: '-30', display_name: 'Atlantic Ocean' }]);
    expect(await fetchNextPublicHolidayForLocation('Atlantic Ocean')).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('returns null for an empty location without fetching', async () => {
    const spy = mockUpstreams([]);
    expect(await fetchNextPublicHolidayForLocation('  ')).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });
});
