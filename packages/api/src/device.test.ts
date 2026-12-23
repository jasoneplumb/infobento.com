import { describe, it, expect, beforeEach } from 'vitest';
import { createDb, createDevice, setConfig, type DB } from './db.js';
import {
  effectiveLastModified,
  etagMatches,
  formatHttpDate,
  frameETag,
  getDeviceConfigForPull,
  getDeviceFrameForPull,
  getDeviceFramesForPull,
  isNotModified,
  parseDepthDeclaration,
  parseOrientation,
  parsePanelDeclaration,
  refreshIntervalSeconds,
  SUPPORTED_PANELS,
} from './device.js';
import { InMemoryCache } from '@infobento/data';
import type { HydrateDeps } from './hydrate.js';

/** Non-weather provider stubs — these tests exercise text/weather boxes only. */
const NULL_PROVIDERS = {
  fetchUtcOffset: async () => null,
  fetchForecast: async () => null,
  fetchForecast3D: async () => null,
  fetchSunTimes: async () => null,
  fetchAirQuality: async () => null,
  fetchUvIndex: async () => null,
  fetchPollen: async () => null,
  fetchStocks: async () => null,
  fetchHoroscope: async () => null,
  fetchOnThisDay: async () => null,
  fetchQuote: async () => null,
  fetchNextPublicHoliday: async () => null,
} satisfies Omit<HydrateDeps, 'cache' | 'fetchWeather'>;

/** Hydration deps with a never-succeeds weather fetcher (configs here are text). */
function makeDeps(): HydrateDeps {
  return { cache: new InMemoryCache(), fetchWeather: async () => null, ...NULL_PROVIDERS };
}

const HOUR_MS = 3_600_000;

const SAMPLE_CONFIG = {
  boxes: [{ id: '1', type: 'text', label: 'Hello', config: { type: 'text', text: 'World' } }],
  refreshesPerDay: 2,
} as const;
const SAMPLE_CONFIG_JSON = JSON.stringify(SAMPLE_CONFIG);

function seedDeviceWithConfig(db: DB): { id: string; lastModifiedMs: number } {
  const d = createDevice(db, { pairCode: 'PAIR-001' });
  setConfig(db, d.id, SAMPLE_CONFIG_JSON);
  // Re-read to pick up the post-setConfig last_modified.
  const fresh = db.prepare('SELECT last_modified FROM devices WHERE id = ?').get(d.id) as {
    last_modified: number;
  };
  return { id: d.id, lastModifiedMs: fresh.last_modified };
}

describe('isNotModified', () => {
  it('returns false when header is missing', () => {
    expect(isNotModified(null, Date.now())).toBe(false);
  });

  it('returns false when header is unparseable', () => {
    expect(isNotModified('not a date', Date.now())).toBe(false);
  });

  it('returns true when stored time is at or before header (second precision)', () => {
    const ms = 1_700_000_000_000; // arbitrary
    const header = new Date(ms).toUTCString();
    expect(isNotModified(header, ms)).toBe(true);
    // 999ms drift inside the same second → still not modified
    expect(isNotModified(header, ms + 999)).toBe(true);
  });

  it('returns false when stored time is strictly after header (next second)', () => {
    const ms = 1_700_000_000_000;
    const header = new Date(ms).toUTCString();
    expect(isNotModified(header, ms + 1000)).toBe(false);
  });
});

describe('parseOrientation', () => {
  it('defaults to landscape when missing or unknown', () => {
    expect(parseOrientation(null)).toBe('landscape');
    expect(parseOrientation(undefined)).toBe('landscape');
    expect(parseOrientation('')).toBe('landscape');
    expect(parseOrientation('weird')).toBe('landscape');
    expect(parseOrientation('LANDSCAPE')).toBe('landscape');
  });

  it('returns portrait only on exact match', () => {
    expect(parseOrientation('portrait')).toBe('portrait');
  });
});

describe('getDeviceConfigForPull', () => {
  let db: DB;
  beforeEach(() => {
    db = createDb(':memory:');
  });

  it('returns 404 for unknown device id', () => {
    expect(getDeviceConfigForPull(db, 'nope', null)).toEqual({ status: 404 });
  });

  it('returns 404 for a device that has no config yet', () => {
    const d = createDevice(db, { pairCode: 'NOCONFIG' });
    expect(getDeviceConfigForPull(db, d.id, null)).toEqual({ status: 404 });
  });

  it('returns 200 with the stored JSON when no If-Modified-Since', () => {
    const { id, lastModifiedMs } = seedDeviceWithConfig(db);
    const r = getDeviceConfigForPull(db, id, null);
    expect(r.status).toBe(200);
    if (r.status !== 200) throw new Error('unreachable');
    expect(r.configJson).toBe(SAMPLE_CONFIG_JSON);
    expect(r.lastModifiedMs).toBe(lastModifiedMs);
  });

  it('returns 304 when If-Modified-Since matches stored last_modified', () => {
    const { id, lastModifiedMs } = seedDeviceWithConfig(db);
    const ims = formatHttpDate(lastModifiedMs);
    const r = getDeviceConfigForPull(db, id, ims);
    expect(r.status).toBe(304);
    if (r.status !== 304) throw new Error('unreachable');
    expect(r.lastModifiedMs).toBe(lastModifiedMs);
  });

  it('returns 200 when If-Modified-Since predates stored last_modified', () => {
    const { id, lastModifiedMs } = seedDeviceWithConfig(db);
    const ims = formatHttpDate(lastModifiedMs - 60_000);
    const r = getDeviceConfigForPull(db, id, ims);
    expect(r.status).toBe(200);
  });
});

describe('getDeviceFrameForPull', () => {
  let db: DB;
  beforeEach(() => {
    db = createDb(':memory:');
    delete process.env['INFOBENTO_DATA_BUCKET_SECONDS'];
  });

  it('returns 404 for unknown device id', async () => {
    expect(await getDeviceFrameForPull(db, 'nope', 'landscape', {}, makeDeps())).toEqual({
      status: 404,
    });
  });

  it('returns 404 for a device that has no config', async () => {
    const d = createDevice(db, { pairCode: 'NOCONFIG2' });
    expect(await getDeviceFrameForPull(db, d.id, 'landscape', {}, makeDeps())).toEqual({
      status: 404,
    });
  });

  it('renders the landscape frame and returns 200 with bytes', async () => {
    const { id } = seedDeviceWithConfig(db);
    const r = await getDeviceFrameForPull(db, id, 'landscape', {}, makeDeps());
    expect(r.status).toBe(200);
    if (r.status !== 200) throw new Error('unreachable');
    expect(r.width).toBeGreaterThan(0);
    expect(r.height).toBeGreaterThan(0);
    // 920 x 680 at 2bpp packs to 156,400 bytes.
    expect(r.data.byteLength).toBe(156_400);
    // Landscape is wider than tall.
    expect(r.width).toBeGreaterThanOrEqual(r.height);
    // refreshesPerDay=2 → a 12h (43200s) wake hint for the X-Refresh-Interval header.
    expect(r.refreshIntervalSec).toBe(43_200);
  });

  it('returns a portrait frame with swapped width/height', async () => {
    const { id } = seedDeviceWithConfig(db);
    const r = await getDeviceFrameForPull(db, id, 'portrait', {}, makeDeps());
    expect(r.status).toBe(200);
    if (r.status !== 200) throw new Error('unreachable');
    expect(r.height).toBeGreaterThanOrEqual(r.width);
  });

  it('returns 304 within the window when If-Modified-Since matches', async () => {
    const { id, lastModifiedMs } = seedDeviceWithConfig(db);
    // Pin now to the edit time so effectiveLastModified == lastModifiedMs.
    const r = await getDeviceFrameForPull(
      db,
      id,
      'landscape',
      { ifModifiedSince: formatHttpDate(lastModifiedMs) },
      makeDeps(),
      lastModifiedMs,
    );
    expect(r.status).toBe(304);
    if (r.status !== 304) throw new Error('unreachable');
    // The firmware caches this as its next If-Modified-Since, so it must equal
    // the effective timestamp (here == the config edit time within the window).
    expect(r.lastModifiedMs).toBe(lastModifiedMs);
  });

  it('redraws (200) at the next data-bucket boundary even when the config is unchanged', async () => {
    const { id, lastModifiedMs } = seedDeviceWithConfig(db); // refreshesPerDay=2 → 12h bucket
    const nextBoundary =
      Math.floor(lastModifiedMs / (12 * HOUR_MS)) * (12 * HOUR_MS) + 12 * HOUR_MS;
    const r = await getDeviceFrameForPull(
      db,
      id,
      'landscape',
      { ifModifiedSince: formatHttpDate(lastModifiedMs) }, // device's cached token (from the last draw)
      makeDeps(),
      nextBoundary + 1000, // a wake just past the boundary
    );
    expect(r.status).toBe(200);
    if (r.status !== 200) throw new Error('unreachable');
    // Last-Modified advances to the bucket boundary → the device caches the new
    // token and gets 304 again until the *next* boundary.
    expect(r.lastModifiedMs).toBe(nextBoundary);
  });

  it('hydrates a weather box via the injected fetcher', async () => {
    const cfg = {
      boxes: [{ id: 'w', type: 'weather', config: { type: 'weather', city: 'Portland' } }],
      refreshesPerDay: 2,
    };
    const d = createDevice(db, { pairCode: 'WX' });
    setConfig(db, d.id, JSON.stringify(cfg));
    let requested = '';
    const deps: HydrateDeps = {
      cache: new InMemoryCache(),
      fetchWeather: async (loc) => {
        requested = loc;
        return { temperature: 70, condition: 'Clear', high: 75, low: 60 };
      },
      ...NULL_PROVIDERS,
    };
    const r = await getDeviceFrameForPull(db, d.id, 'landscape', {}, deps);
    expect(r.status).toBe(200);
    expect(requested).toBe('Portland');
  });

  it('returns 500 when stored config is corrupt JSON', async () => {
    const d = createDevice(db, { pairCode: 'BADJSON' });
    setConfig(db, d.id, '{ this is not json');
    const r = await getDeviceFrameForPull(db, d.id, 'landscape', {}, makeDeps());
    expect(r.status).toBe(500);
  });
});

describe('getDeviceFramesForPull', () => {
  let db: DB;
  beforeEach(() => {
    db = createDb(':memory:');
    delete process.env['INFOBENTO_DATA_BUCKET_SECONDS'];
  });

  it('returns 404 for unknown device id', async () => {
    expect(await getDeviceFramesForPull(db, 'nope', {}, makeDeps())).toEqual({ status: 404 });
  });

  it('returns 404 for a device that has no config', async () => {
    const d = createDevice(db, { pairCode: 'NOCONFIG3' });
    expect(await getDeviceFramesForPull(db, d.id, {}, makeDeps())).toEqual({ status: 404 });
  });

  it('returns both orientations in the SAME panel raster (portrait pre-rotated)', async () => {
    const { id } = seedDeviceWithConfig(db);
    const r = await getDeviceFramesForPull(db, id, {}, makeDeps());
    expect(r.status).toBe(200);
    if (r.status !== 200) throw new Error('unreachable');
    // 920 x 680 at 2bpp packs to 156,400 bytes per orientation.
    expect(r.landscape.data.byteLength).toBe(156_400);
    expect(r.portrait.data.byteLength).toBe(156_400);
    // Portrait is rotated 90° into the panel's landscape raster, so BOTH frames
    // share one geometry — the device uploads either with the same code path.
    expect(r.landscape.width).toBeGreaterThanOrEqual(r.landscape.height);
    expect(r.portrait.width).toBe(r.landscape.width);
    expect(r.portrait.height).toBe(r.landscape.height);
    // Same raster, but different content — rotation is not a no-op copy.
    expect(Array.from(r.portrait.data)).not.toEqual(Array.from(r.landscape.data));
    // refreshesPerDay=2 → a 12h (43200s) wake hint, same as /frame.
    expect(r.refreshIntervalSec).toBe(43_200);
  });

  it('returns 304 within the window when If-Modified-Since matches (same gate as /frame)', async () => {
    const { id, lastModifiedMs } = seedDeviceWithConfig(db);
    const r = await getDeviceFramesForPull(
      db,
      id,
      { ifModifiedSince: formatHttpDate(lastModifiedMs) },
      makeDeps(),
      lastModifiedMs,
    );
    expect(r.status).toBe(304);
    if (r.status !== 304) throw new Error('unreachable');
    expect(r.lastModifiedMs).toBe(lastModifiedMs);
    expect(r.refreshIntervalSec).toBe(43_200);
  });

  it('redraws (200) at the next data-bucket boundary even when the config is unchanged', async () => {
    const { id, lastModifiedMs } = seedDeviceWithConfig(db); // refreshesPerDay=2 → 12h bucket
    const nextBoundary =
      Math.floor(lastModifiedMs / (12 * HOUR_MS)) * (12 * HOUR_MS) + 12 * HOUR_MS;
    const r = await getDeviceFramesForPull(
      db,
      id,
      { ifModifiedSince: formatHttpDate(lastModifiedMs) },
      makeDeps(),
      nextBoundary + 1000,
    );
    expect(r.status).toBe(200);
    if (r.status !== 200) throw new Error('unreachable');
    expect(r.lastModifiedMs).toBe(nextBoundary);
  });

  it('returns 500 when stored config is corrupt JSON', async () => {
    const d = createDevice(db, { pairCode: 'BADJSON2' });
    setConfig(db, d.id, '{ this is not json');
    const r = await getDeviceFramesForPull(db, d.id, {}, makeDeps());
    expect(r.status).toBe(500);
  });
});

/**
 * Device-declared panel size (#288): the firmware sends `X-Panel`, the server
 * renders to it whatever size the stored config carries, and the validator
 * encodes the size so a cached frame for one panel never answers for another.
 */
describe('parsePanelDeclaration', () => {
  it('is absent when the header is missing (older firmware)', () => {
    expect(parsePanelDeclaration(undefined)).toEqual({ kind: 'absent' });
    expect(parsePanelDeclaration(null)).toEqual({ kind: 'absent' });
  });

  it('accepts every DEVICE_PROFILES size, tolerating case and surrounding space', () => {
    expect(parsePanelDeclaration('800x480')).toEqual({
      kind: 'supported',
      panel: { widthPx: 800, heightPx: 480 },
    });
    expect(parsePanelDeclaration(' 920X680 ')).toEqual({
      kind: 'supported',
      panel: { widthPx: 920, heightPx: 680 },
    });
    expect(parsePanelDeclaration('1872x1404')).toEqual({
      kind: 'supported',
      panel: { widthPx: 1872, heightPx: 1404 },
    });
    expect(SUPPORTED_PANELS).toEqual(['800x480', '1872x1404', '920x680']);
  });

  it.each(['', '480x800', '1024x768', '800 x 480', '800x480x2', 'e1001', '-800x480', '0800x0480'])(
    'rejects %j as unsupported',
    (raw) => {
      expect(parsePanelDeclaration(raw)).toEqual({ kind: 'unsupported', raw });
    },
  );

  it('reports an unsupported value trimmed', () => {
    expect(parsePanelDeclaration(' 1024x600 ')).toEqual({ kind: 'unsupported', raw: '1024x600' });
  });
});

describe('frameETag / etagMatches', () => {
  const ms = 1_700_000_000_500;

  it('encodes the freshness second, the render size, and the representation', () => {
    const panel = { widthPx: 800, heightPx: 480 };
    expect(frameETag(ms, panel, 'both')).toBe('"1700000000-800x480-both"');
    expect(frameETag(ms, panel, 'portrait')).toBe('"1700000000-800x480-portrait"');
    expect(frameETag(ms, null, 'landscape')).toBe('"1700000000-config-landscape"');
  });

  it('marks a 4-bit validator, and leaves 2-bit ones in their original form (#345)', () => {
    const panel = { widthPx: 800, heightPx: 480 };
    expect(frameETag(ms, panel, 'both', true)).toBe('"1700000000-800x480-both-4bpp"');
    expect(frameETag(ms, panel, 'both', false)).toBe(frameETag(ms, panel, 'both'));
  });

  it('matches exact, weak, listed, and wildcard If-None-Match values', () => {
    const tag = '"1700000000-800x480-both"';
    expect(etagMatches(tag, tag)).toBe(true);
    expect(etagMatches(`W/${tag}`, tag)).toBe(true);
    expect(etagMatches(`"other", ${tag}`, tag)).toBe(true);
    expect(etagMatches('*', tag)).toBe(true);
    expect(etagMatches('"1700000000-920x680-both"', tag)).toBe(false);
    // A comma inside a quoted tag is part of the tag, not a list separator.
    expect(etagMatches('"a,b"', '"a,b"')).toBe(true);
    expect(etagMatches('"a,b"', '"a"')).toBe(false);
    expect(etagMatches('', tag)).toBe(false);
  });
});

describe('frame pulls with a declared panel (#288)', () => {
  let db: DB;
  const E1001 = { widthPx: 800, heightPx: 480 } as const;
  beforeEach(() => {
    db = createDb(':memory:');
    delete process.env['INFOBENTO_DATA_BUCKET_SECONDS'];
  });

  it('renders both frames at the declared size, not the config default', async () => {
    const { id } = seedDeviceWithConfig(db); // no width/height → would be 920x680
    const r = await getDeviceFramesForPull(db, id, { panel: E1001 }, makeDeps());
    expect(r.status).toBe(200);
    if (r.status !== 200) throw new Error('unreachable');
    expect(r.landscape).toMatchObject({ width: 800, height: 480 });
    expect(r.portrait).toMatchObject({ width: 800, height: 480 });
    // 800 x 480 at 2bpp = the firmware's IB_FRAME_LEN.
    expect(r.landscape.data.byteLength).toBe(96_000);
    expect(r.portrait.data.byteLength).toBe(96_000);
    expect(r.landscape.bitsPerPixel).toBe(2);
    expect(r.portrait.bitsPerPixel).toBe(2);
  });

  it('packs the E1003 at 4 bits per pixel and says so', async () => {
    const { id } = seedDeviceWithConfig(db);
    const r = await getDeviceFramesForPull(
      db,
      id,
      { panel: { widthPx: 1872, heightPx: 1404 } },
      makeDeps(),
    );
    expect(r.status).toBe(200);
    if (r.status !== 200) throw new Error('unreachable');
    expect(r.landscape).toMatchObject({ width: 1872, height: 1404, bitsPerPixel: 4 });
    expect(r.portrait).toMatchObject({ width: 1872, height: 1404, bitsPerPixel: 4 });
    // Portrait is delivered rotated into the panel's landscape raster, so both
    // halves have the same size.
    expect(r.landscape.data.byteLength).toBe((1872 / 2) * 1404);
    expect(r.portrait.data.byteLength).toBe((1872 / 2) * 1404);
  });

  it('overrides a stored config width/height that disagrees with the hardware', async () => {
    const d = createDevice(db, { pairCode: 'MISMATCH' });
    setConfig(db, d.id, JSON.stringify({ ...SAMPLE_CONFIG, width: 920, height: 680 }));
    const declared = await getDeviceFrameForPull(
      db,
      d.id,
      'landscape',
      { panel: E1001 },
      makeDeps(),
    );
    expect(declared).toMatchObject({ status: 200, width: 800, height: 480 });
    // Older firmware declares nothing and keeps today's behavior: the config's size.
    const legacy = await getDeviceFrameForPull(db, d.id, 'landscape', {}, makeDeps());
    expect(legacy).toMatchObject({ status: 200, width: 920, height: 680 });
  });

  it('answers 304 to a matching If-None-Match and carries the same ETag', async () => {
    const { id, lastModifiedMs } = seedDeviceWithConfig(db);
    const first = await getDeviceFramesForPull(
      db,
      id,
      { panel: E1001 },
      makeDeps(),
      lastModifiedMs,
    );
    if (first.status !== 200) throw new Error('unreachable');
    expect(first.etag).toBe(frameETag(lastModifiedMs, E1001, 'both'));
    const second = await getDeviceFramesForPull(
      db,
      id,
      { panel: E1001, ifNoneMatch: first.etag },
      makeDeps(),
      lastModifiedMs,
    );
    expect(second).toMatchObject({ status: 304, etag: first.etag });
  });

  it("never 304s one orientation with the other orientation's validator", async () => {
    const { id, lastModifiedMs } = seedDeviceWithConfig(db);
    const req = { panel: E1001, ifNoneMatch: frameETag(lastModifiedMs, E1001, 'landscape') };
    const land = await getDeviceFrameForPull(db, id, 'landscape', req, makeDeps(), lastModifiedMs);
    expect(land.status).toBe(304);
    const port = await getDeviceFrameForPull(db, id, 'portrait', req, makeDeps(), lastModifiedMs);
    expect(port.status).toBe(200);
  });

  it('treats an empty If-None-Match as absent and falls back to If-Modified-Since', async () => {
    const { id, lastModifiedMs } = seedDeviceWithConfig(db);
    const r = await getDeviceFramesForPull(
      db,
      id,
      { panel: E1001, ifNoneMatch: '  ', ifModifiedSince: formatHttpDate(lastModifiedMs) },
      makeDeps(),
      lastModifiedMs,
    );
    expect(r.status).toBe(304);
  });

  it('re-renders (200) when the validator was issued for a different panel size', async () => {
    const { id, lastModifiedMs } = seedDeviceWithConfig(db);
    const otherPanel = frameETag(lastModifiedMs, { widthPx: 920, heightPx: 680 }, 'both');
    const r = await getDeviceFramesForPull(
      db,
      id,
      // If-Modified-Since alone would say 304; If-None-Match takes precedence.
      {
        panel: E1001,
        ifNoneMatch: otherPanel,
        ifModifiedSince: formatHttpDate(lastModifiedMs),
      },
      makeDeps(),
      lastModifiedMs,
    );
    expect(r.status).toBe(200);
  });
});

describe('effectiveLastModified', () => {
  beforeEach(() => {
    delete process.env['INFOBENTO_DATA_BUCKET_SECONDS'];
  });

  it('uses the config edit time when it is newer than the bucket boundary', () => {
    const now = 1_700_000_000_000;
    expect(effectiveLastModified({ last_modified: now, refreshes_per_day: 2 }, now)).toBe(now);
  });

  it('advances to the 12h boundary for an old config (refreshesPerDay=2)', () => {
    const bucket = 12 * HOUR_MS;
    const now = 5 * bucket + 123_456;
    expect(effectiveLastModified({ last_modified: 0, refreshes_per_day: 2 }, now)).toBe(5 * bucket);
  });

  it('uses a 24h bucket for refreshesPerDay=1', () => {
    const bucket = 24 * HOUR_MS;
    const now = 3 * bucket + 999;
    expect(effectiveLastModified({ last_modified: 0, refreshes_per_day: 1 }, now)).toBe(3 * bucket);
  });

  it('uses an 8h bucket for the default refreshesPerDay=3', () => {
    const bucket = 8 * HOUR_MS;
    const now = 2 * bucket + 42;
    expect(effectiveLastModified({ last_modified: 0, refreshes_per_day: 3 }, now)).toBe(2 * bucket);
  });

  it('disables the scheduled bucket for refreshesPerDay=0 (only config edits advance)', () => {
    const now = 5 * 8 * HOUR_MS + 123;
    // Old config, refresh off → stays pinned to last_modified, never advances.
    expect(effectiveLastModified({ last_modified: 1000, refreshes_per_day: 0 }, now)).toBe(1000);
  });

  it('honors the INFOBENTO_DATA_BUCKET_SECONDS bench override', () => {
    process.env['INFOBENTO_DATA_BUCKET_SECONDS'] = '60';
    const now = 1000 * 60_000 + 30_000; // 30s into a 60s bucket
    expect(effectiveLastModified({ last_modified: 0, refreshes_per_day: 2 }, now)).toBe(
      1000 * 60_000,
    );
  });

  it('ignores a sub-1s override (no NaN bucket) and falls back to the cadence', () => {
    process.env['INFOBENTO_DATA_BUCKET_SECONDS'] = '0.0001';
    const bucket = 12 * HOUR_MS; // refreshesPerDay=2 default
    const now = 4 * bucket + 5;
    const result = effectiveLastModified({ last_modified: 0, refreshes_per_day: 2 }, now);
    expect(Number.isNaN(result)).toBe(false);
    expect(result).toBe(4 * bucket);
  });
});

describe('refreshIntervalSeconds', () => {
  beforeEach(() => {
    delete process.env['INFOBENTO_DATA_BUCKET_SECONDS'];
  });

  it('maps the cadence to whole seconds (interval = 86400 / n)', () => {
    expect(refreshIntervalSeconds(1)).toBe(86_400); // 24h
    expect(refreshIntervalSeconds(3)).toBe(28_800); // 8h (default)
    expect(refreshIntervalSeconds(5760)).toBe(15); // ~15s testing low end
  });

  it('returns null when scheduled refresh is disabled (0)', () => {
    expect(refreshIntervalSeconds(0)).toBeNull();
  });

  it('honors the bench override', () => {
    process.env['INFOBENTO_DATA_BUCKET_SECONDS'] = '15';
    expect(refreshIntervalSeconds(1)).toBe(15);
    // Override wins even when refresh is otherwise disabled.
    expect(refreshIntervalSeconds(0)).toBe(15);
  });
});

describe('parseDepthDeclaration (#345)', () => {
  it('is absent when the header is missing (older firmware)', () => {
    expect(parseDepthDeclaration(undefined)).toEqual({ kind: 'absent' });
    expect(parseDepthDeclaration(null)).toEqual({ kind: 'absent' });
  });

  it('accepts exactly 2 and 4, tolerating surrounding space', () => {
    expect(parseDepthDeclaration('2')).toEqual({ kind: 'supported', bitsPerPixel: 2 });
    expect(parseDepthDeclaration(' 4 ')).toEqual({ kind: 'supported', bitsPerPixel: 4 });
  });

  it.each(['', '3', '8', '04', '4 bits', 'four'])('rejects %j as unsupported', (raw) => {
    expect(parseDepthDeclaration(raw)).toEqual({ kind: 'unsupported', raw: raw.trim() });
  });
});

describe('frame pulls at 4 bits (#345)', () => {
  let db: DB;
  const E1001 = { widthPx: 800, heightPx: 480 } as const;
  const GDEH = { widthPx: 920, heightPx: 680 } as const;
  const E1003 = { widthPx: 1872, heightPx: 1404 } as const;
  beforeEach(() => {
    db = createDb(':memory:');
    delete process.env['INFOBENTO_DATA_BUCKET_SECONDS'];
  });

  type Seeded = { id: string; lastModifiedMs: number };
  async function pull(
    device: Seeded,
    panel: { readonly widthPx: number; readonly heightPx: number } | null,
    depth: 2 | 4 | null,
    ifNoneMatch?: string,
  ) {
    return getDeviceFramesForPull(
      db,
      device.id,
      { panel, depth, ...(ifNoneMatch ? { ifNoneMatch } : {}) },
      makeDeps(),
      device.lastModifiedMs,
    );
  }

  it('draws the E1001 at 4 bits when asked, with a 4-bit validator', async () => {
    const r = await pull(seedDeviceWithConfig(db), E1001, 4);
    if (r.status !== 200) throw new Error('unreachable');
    expect(r.landscape).toMatchObject({ width: 800, height: 480, bitsPerPixel: 4 });
    expect(r.portrait).toMatchObject({ width: 800, height: 480, bitsPerPixel: 4 });
    expect(r.landscape.data.byteLength).toBe(192_000);
    expect(r.portrait.data.byteLength).toBe(192_000);
    expect(r.etag).toMatch(/^"\d+-800x480-both-4bpp"$/);
  });

  it('draws one orientation at 4 bits too', async () => {
    const { id, lastModifiedMs } = seedDeviceWithConfig(db);
    const r = await getDeviceFrameForPull(
      db,
      id,
      'landscape',
      { panel: E1001, depth: 4 },
      makeDeps(),
      lastModifiedMs,
    );
    if (r.status !== 200) throw new Error('unreachable');
    expect(r.bitsPerPixel).toBe(4);
    expect(r.data.byteLength).toBe(192_000);
  });

  it('keeps 2 bits, and the original validator, without a request or when 2 is asked for', async () => {
    const device = seedDeviceWithConfig(db);
    for (const depth of [null, 2] as const) {
      const r = await pull(device, E1001, depth);
      if (r.status !== 200) throw new Error('unreachable');
      expect(r.landscape.bitsPerPixel).toBe(2);
      expect(r.landscape.data.byteLength).toBe(96_000);
      expect(r.etag).toMatch(/^"\d+-800x480-both"$/);
    }
  });

  it('ignores the request from a device that declared no panel size', async () => {
    const r = await pull(seedDeviceWithConfig(db), null, 4);
    if (r.status !== 200) throw new Error('unreachable');
    expect(r.landscape.bitsPerPixel).toBe(2);
    expect(r.etag).toMatch(/^"\d+-config-both"$/);
  });

  it('ignores the request on a panel with no gray model, and leaves a natively 4-bit one alone', async () => {
    const device = seedDeviceWithConfig(db);
    const gdeh = await pull(device, GDEH, 4);
    if (gdeh.status !== 200) throw new Error('unreachable');
    expect(gdeh.landscape.bitsPerPixel).toBe(2);
    expect(gdeh.etag).toMatch(/^"\d+-920x680-both"$/);

    const e1003 = await pull(device, E1003, 4);
    if (e1003.status !== 200) throw new Error('unreachable');
    expect(e1003.landscape.bitsPerPixel).toBe(4);
    expect(e1003.etag).toMatch(/^"\d+-1872x1404-both"$/);
  });

  it('answers 304 only to a validator issued for the same depth', async () => {
    const device = seedDeviceWithConfig(db);
    const fourBit = frameETag(device.lastModifiedMs, E1001, 'both', true);
    const twoBit = frameETag(device.lastModifiedMs, E1001, 'both');

    expect((await pull(device, E1001, 4, fourBit)).status).toBe(304);
    expect((await pull(device, E1001, 4, twoBit)).status).toBe(200); // re-render at 4 bits
    expect((await pull(device, E1001, null, fourBit)).status).toBe(200); // and back to 2 bits
    expect((await pull(device, E1001, null, twoBit)).status).toBe(304);
  });
});
