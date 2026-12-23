/**
 * Intent: Pure-function helpers for the firmware's device-pull endpoints.
 * Context: Issue #75 — `GET /api/device/:id/{config,frame}`. Server-side
 *   rendering: the device sends only its id and the server renders from the
 *   config it holds for that device. Device id is the bearer secret (no auth
 *   header — long opaque token treated like an API key).
 * Pattern: Endpoint logic separated from Hono so the cases (200/304/404/500)
 *   can be unit-tested without standing up a server.
 */

import { DEVICE_PROFILES, type BentoConfig } from '@infobento/core';
import { renderBoth, rotateFrameBuffer90 } from '@infobento/renderer';
import { getDevice, type DB, type Device } from './db.js';
import { hydrateConfig, type HydrateDeps } from './hydrate.js';

export type Orientation = 'landscape' | 'portrait';

export type DeviceConfigResult =
  | { readonly status: 200; readonly configJson: string; readonly lastModifiedMs: number }
  | { readonly status: 304; readonly lastModifiedMs: number }
  | { readonly status: 404 };

/** Freshness metadata every 200/304 frame pull carries, whatever its body. */
export interface FrameFreshness {
  readonly lastModifiedMs: number;
  /** Strong validator (`ETag`) — encodes the freshness timestamp AND the render size. */
  readonly etag: string;
  /** Seconds until the next pull (`X-Refresh-Interval`); null = disabled. */
  readonly refreshIntervalSec: number | null;
}

export type DeviceFrameResult =
  | ({
      readonly status: 200;
      readonly data: Uint8Array;
      readonly width: number;
      readonly height: number;
      readonly bitsPerPixel: 2 | 4;
    } & FrameFreshness)
  | ({ readonly status: 304 } & FrameFreshness)
  | { readonly status: 404 }
  | { readonly status: 500; readonly error: string };

/** One rendered orientation's payload — the raw packed buffer, its dimensions and depth. */
export interface FramePayload {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
  /** 2 = 4 gray levels, 4 = 16 gray levels (the E1003). */
  readonly bitsPerPixel: 2 | 4;
}

/**
 * Result of the combined `GET /api/device/:id/frames` pull: BOTH orientations in
 * one response so the device can flip locally (issue #160, RFC 0002). Shares the
 * 304/404/500 shapes with `DeviceFrameResult` so the two endpoints' freshness
 * semantics stay identical.
 */
export type DeviceFramesResult =
  | ({
      readonly status: 200;
      readonly landscape: FramePayload;
      readonly portrait: FramePayload;
    } & FrameFreshness)
  | ({ readonly status: 304 } & FrameFreshness)
  | { readonly status: 404 }
  | { readonly status: 500; readonly error: string };

/** Native landscape panel dimensions (long × short), as a device declares them. */
export interface PanelSize {
  readonly widthPx: number;
  readonly heightPx: number;
}

/**
 * What the device said about its panel in the `X-Panel` request header (#288).
 * `absent` = older firmware, so the server falls back to the config's
 * width/height; `unsupported` = a declared size outside `DEVICE_PROFILES`, which
 * the route answers with a distinct 422 rather than rendering a frame the device
 * would discard.
 */
export type PanelDeclaration =
  | { readonly kind: 'absent' }
  | { readonly kind: 'supported'; readonly panel: PanelSize }
  | { readonly kind: 'unsupported'; readonly raw: string };

/**
 * What the device said about the frame depth it wants in the `X-Panel-Depth`
 * request header (#345). `absent` = older firmware, which keeps getting the
 * panel's own depth; `unsupported` = anything but `2` or `4`, which the route
 * answers with a 422 like a bad `X-Panel`.
 */
export type DepthDeclaration =
  | { readonly kind: 'absent' }
  | { readonly kind: 'supported'; readonly bitsPerPixel: 2 | 4 }
  | { readonly kind: 'unsupported'; readonly raw: string };

/** The `X-Panel-Depth` values the server accepts, for the 422 body and log line. */
export const SUPPORTED_DEPTHS: readonly string[] = ['2', '4'];

/** Parse the `X-Panel-Depth` header: exactly `2` or `4`, nothing else. */
export function parseDepthDeclaration(raw: string | null | undefined): DepthDeclaration {
  if (raw === null || raw === undefined) return { kind: 'absent' };
  const value = raw.trim();
  if (value === '2') return { kind: 'supported', bitsPerPixel: 2 };
  if (value === '4') return { kind: 'supported', bitsPerPixel: 4 };
  return { kind: 'unsupported', raw: value };
}

/** The validators, panel size and frame depth a device sent with a frame pull. */
export interface FramePullRequest {
  readonly ifModifiedSince?: string | null;
  readonly ifNoneMatch?: string | null;
  /** Declared panel size; null/omitted renders at the config's width/height. */
  readonly panel?: PanelSize | null;
  /** Frame depth asked for; null/omitted gets the panel's own depth. */
  readonly depth?: 2 | 4 | null;
}

/** `WIDTHxHEIGHT` in decimal pixels without leading zeros, e.g. `800x480`. */
const PANEL_RE = /^([1-9]\d{0,4})x([1-9]\d{0,4})$/;

/**
 * Parse the `X-Panel` header against `DEVICE_PROFILES`. Only an exact native
 * landscape size from that list is accepted — the profiles are the panels the
 * renderer is laid out for, so anything else (a typo, a swapped `480x800`, an
 * unknown panel) is `unsupported`. A missing header is `absent`; a present but
 * empty one is a firmware bug and counts as `unsupported`, so it surfaces.
 */
export function parsePanelDeclaration(raw: string | null | undefined): PanelDeclaration {
  if (raw === null || raw === undefined) return { kind: 'absent' };
  const m = PANEL_RE.exec(raw.trim().toLowerCase());
  if (m) {
    const widthPx = Number(m[1]);
    const heightPx = Number(m[2]);
    if (DEVICE_PROFILES.some((p) => p.widthPx === widthPx && p.heightPx === heightPx)) {
      return { kind: 'supported', panel: { widthPx, heightPx } };
    }
  }
  return { kind: 'unsupported', raw: raw.trim() };
}

/** A panel size in its `X-Panel` wire form, e.g. `800x480`. */
function formatPanel(p: PanelSize): string {
  return `${p.widthPx}x${p.heightPx}`;
}

/** The `X-Panel` values the server accepts, for the 422 body and log line. */
export const SUPPORTED_PANELS: readonly string[] = DEVICE_PROFILES.map(formatPanel);

/** Which representation a validator describes: the dual `/frames` body or one `/frame` orientation. */
export type FrameVariant = 'both' | Orientation;

/**
 * Whether a pull is drawn at 4 bits through the panel's gray model: asked for with
 * `X-Panel-Depth: 4`, from a device that declared its size, on a panel that draws 16
 * levels at a depth of 2 by default. Every other pull (no request, an undeclared
 * size, a panel that cannot, one that is natively 4-bit) draws at the panel's own
 * depth, exactly as before.
 */
function opensGrayModel(req: FramePullRequest): boolean {
  const { panel, depth } = req;
  if (!panel || depth !== 4) return false;
  return DEVICE_PROFILES.some(
    (p) => p.widthPx === panel.widthPx && p.heightPx === panel.heightPx && p.grayModel,
  );
}

/**
 * The frame validator: the effective freshness second, the size the frame is
 * rendered at, and which representation it is. A validator issued for one panel
 * size, orientation, or endpoint can never answer 304 for another, and neither
 * can one issued for 2-bit frames for a 4-bit pull (`-4bpp`; 2-bit validators
 * keep their original form). Without a
 * declared panel the size comes from the stored config, whose edits already
 * advance `last_modified`, so the token `config` suffices — and keeps the 304
 * path free of a `config_json` parse.
 */
export function frameETag(
  effectiveMs: number,
  panel: PanelSize | null,
  variant: FrameVariant,
  fourBit = false,
): string {
  const size = panel ? formatPanel(panel) : 'config';
  return `"${Math.floor(effectiveMs / 1000)}-${size}-${variant}${fourBit ? '-4bpp' : ''}"`;
}

/** RFC 9110 `If-None-Match` evaluation for GET (weak comparison, `*` matches). */
export function etagMatches(headerValue: string, etag: string): boolean {
  // One entity-tag (optionally weak) or `*`; tags are quoted, so a comma inside
  // one is not a separator. A literal here, so no `lastIndex` is shared.
  for (const m of headerValue.matchAll(/(?:W\/)?("[^"]*")|\*/g)) {
    if (m[0] === '*' || m[1] === etag) return true;
  }
  return false;
}

/**
 * Compare an `If-Modified-Since` header value to a stored ms timestamp.
 * HTTP dates are second-precision, so we floor both sides to seconds before
 * comparing — otherwise a same-second header value would be misread as stale.
 */
export function isNotModified(headerValue: string | null, lastModifiedMs: number): boolean {
  if (!headerValue) return false;
  const headerMs = Date.parse(headerValue);
  if (Number.isNaN(headerMs)) return false;
  return Math.floor(lastModifiedMs / 1000) <= Math.floor(headerMs / 1000);
}

/** Format an ms timestamp as an HTTP-date (RFC 7231 IMF-fixdate). */
export function formatHttpDate(ms: number): string {
  return new Date(ms).toUTCString();
}

const DAY_MS = 86_400_000;

/**
 * Width of the data-freshness bucket, in ms — the device cadence
 * `86400 / refreshesPerDay` (RFC 0001 §4). Returns `null` when scheduled refresh
 * is disabled (`refreshesPerDay` 0/invalid), so the frame changes only on a
 * config edit. `INFOBENTO_DATA_BUCKET_SECONDS` overrides it for bench testing
 * (e.g. 15 → a fresh frame every 15s) and wins even when refresh is disabled.
 */
function dataBucketMs(refreshesPerDay: number): number | null {
  const override = process.env['INFOBENTO_DATA_BUCKET_SECONDS'];
  if (override !== undefined) {
    const secs = Number(override);
    // Require ≥1s so a fractional/typo value can't floor to a 0ms bucket, which
    // would make the boundary `Math.floor(now / 0) * 0` → NaN.
    if (Number.isFinite(secs) && secs >= 1) return Math.floor(secs * 1000);
  }
  // 0 (or anything < 1) disables the scheduled bucket.
  if (!Number.isFinite(refreshesPerDay) || refreshesPerDay < 1) return null;
  return Math.floor(DAY_MS / refreshesPerDay);
}

/**
 * The timestamp the frame's 304-gating compares against: the later of the
 * config's last edit and the current data-bucket boundary. Within a window the
 * device gets 304 (battery saved); at the boundary this advances → 200 → exactly
 * one redraw with freshly hydrated data (RFC 0001 §4). Computed from the
 * denormalized `refreshes_per_day`, so the cheap pre-parse 304 path survives.
 * When refresh is disabled, only a config edit (`last_modified`) advances it.
 */
export function effectiveLastModified(
  device: Pick<Device, 'last_modified' | 'refreshes_per_day'>,
  nowMs: number,
): number {
  const bucket = dataBucketMs(device.refreshes_per_day);
  if (bucket === null) return device.last_modified;
  const boundary = Math.floor(nowMs / bucket) * bucket;
  return Math.max(device.last_modified, boundary);
}

/**
 * The cadence (in whole seconds) the device should sleep before its next pull,
 * sent as the `X-Refresh-Interval` header so the editor's refresh setting drives
 * a real device end-to-end. Mirrors `dataBucketMs` precedence (env override →
 * config), and is `null` when scheduled refresh is disabled — the firmware then
 * keeps its build-time default.
 */
export function refreshIntervalSeconds(refreshesPerDay: number): number | null {
  const bucket = dataBucketMs(refreshesPerDay);
  return bucket === null ? null : Math.floor(bucket / 1000);
}

export function getDeviceConfigForPull(
  db: DB,
  deviceId: string,
  ifModifiedSince: string | null,
): DeviceConfigResult {
  const device = getDevice(db, deviceId);
  if (!device || !device.config_json) return { status: 404 };
  if (isNotModified(ifModifiedSince, device.last_modified)) {
    return { status: 304, lastModifiedMs: device.last_modified };
  }
  return {
    status: 200,
    configJson: device.config_json,
    lastModifiedMs: device.last_modified,
  };
}

/**
 * Shared pull pipeline for the frame endpoints: device lookup → 304 gate →
 * parse → hydrate → `renderBoth`. Both `getDeviceFrameForPull` (one orientation)
 * and `getDeviceFramesForPull` (both) thin-wrap this, so their 304/404/500 paths
 * and freshness semantics are identical by construction — not by copy-paste.
 * On 200 it hands back the full dual render; the caller projects what it needs.
 */
type FramePullResult =
  | ({ readonly status: 200; readonly dual: ReturnType<typeof renderBoth> } & FrameFreshness)
  | ({ readonly status: 304 } & FrameFreshness)
  | { readonly status: 404 }
  | { readonly status: 500; readonly error: string };

async function pullDeviceFrames(
  db: DB,
  deviceId: string,
  req: FramePullRequest,
  variant: FrameVariant,
  deps: HydrateDeps,
  nowMs: number,
): Promise<FramePullResult> {
  const device = getDevice(db, deviceId);
  if (!device || !device.config_json) return { status: 404 };
  const panel = req.panel ?? null;
  // Wake-cadence hint, sent on both 304 and 200 so the device's sleep tracks the
  // configured interval even on a battery-saving 304 skip.
  const refreshIntervalSec = refreshIntervalSeconds(device.refreshes_per_day);
  // Gate on the effective timestamp (config edit OR data-bucket boundary) and,
  // via the ETag, the render size. This runs before JSON.parse / hydrate, so a
  // 304 wake stays allocation-free. If-None-Match takes precedence over
  // If-Modified-Since when both are sent (RFC 9110 §13.2.2); older firmware
  // sends only the latter.
  const effectiveMs = effectiveLastModified(device, nowMs);
  const fourBit = opensGrayModel(req);
  const etag = frameETag(effectiveMs, panel, variant, fourBit);
  const fresh = { lastModifiedMs: effectiveMs, etag, refreshIntervalSec };
  // An empty If-None-Match carries no validator, so it falls through to IMS.
  const ifNoneMatch = req.ifNoneMatch?.trim();
  const notModified = ifNoneMatch
    ? etagMatches(ifNoneMatch, etag)
    : isNotModified(req.ifModifiedSince ?? null, effectiveMs);
  if (notModified) return { status: 304, ...fresh };
  let config: BentoConfig;
  try {
    config = JSON.parse(device.config_json) as BentoConfig;
  } catch {
    return { status: 500, error: 'stored config is not valid JSON' };
  }
  // hydrateConfig resolves per-box and swallows provider failures (→ placeholder),
  // so it shouldn't throw; guard anyway so an unexpected error doesn't 500 the
  // whole panel.
  let hydrated: BentoConfig;
  try {
    hydrated = await hydrateConfig(config, deps);
  } catch (e) {
    return { status: 500, error: e instanceof Error ? e.message : 'hydration failed' };
  }
  // A declared panel is the hardware's own size, so it overrides whatever the
  // editor saved (#288); older firmware declares nothing and gets the config's.
  const sized: BentoConfig = panel
    ? { ...hydrated, width: panel.widthPx, height: panel.heightPx }
    : hydrated;
  try {
    const dual = renderBoth(sized, fourBit ? { bitsPerPixel: 4 } : undefined);
    return { status: 200, dual, ...fresh };
  } catch (e) {
    return { status: 500, error: e instanceof Error ? e.message : 'render failed' };
  }
}

export async function getDeviceFrameForPull(
  db: DB,
  deviceId: string,
  orientation: Orientation,
  req: FramePullRequest,
  deps: HydrateDeps,
  nowMs: number = Date.now(),
): Promise<DeviceFrameResult> {
  const r = await pullDeviceFrames(db, deviceId, req, orientation, deps, nowMs);
  if (r.status !== 200) return r;
  const fb = orientation === 'portrait' ? r.dual.portrait : r.dual.landscape;
  return {
    status: 200,
    data: fb.data,
    width: fb.width,
    height: fb.height,
    bitsPerPixel: fb.bitsPerPixel,
    lastModifiedMs: r.lastModifiedMs,
    etag: r.etag,
    refreshIntervalSec: r.refreshIntervalSec,
  };
}

/**
 * Combined pull: render once, return BOTH orientations (issue #160, RFC 0002).
 * Identical 304/404/500 gating to `getDeviceFrameForPull` — the device caches
 * both frames so a manual orientation flip needs no network round trip.
 *
 * The portrait half is rotated 90° into the panel's fixed landscape raster
 * (`rotateFrameBuffer90`) so BOTH frames share one geometry and a deep-sleep
 * device uploads either with the same code path — no on-device transform. The
 * web editor's dual preview keeps the true W<H portrait via the separate
 * `/preview` PNG path, which is unaffected.
 */
export async function getDeviceFramesForPull(
  db: DB,
  deviceId: string,
  req: FramePullRequest,
  deps: HydrateDeps,
  nowMs: number = Date.now(),
): Promise<DeviceFramesResult> {
  const r = await pullDeviceFrames(db, deviceId, req, 'both', deps, nowMs);
  if (r.status !== 200) return r;
  const toPayload = (fb: ReturnType<typeof renderBoth>['landscape']): FramePayload => ({
    data: fb.data,
    width: fb.width,
    height: fb.height,
    bitsPerPixel: fb.bitsPerPixel,
  });
  return {
    status: 200,
    landscape: toPayload(r.dual.landscape),
    // Deliver portrait in the panel's landscape raster (rotated), same geometry
    // as landscape, so the device's uploadFrame is orientation-agnostic.
    portrait: toPayload(rotateFrameBuffer90(r.dual.portrait)),
    lastModifiedMs: r.lastModifiedMs,
    etag: r.etag,
    refreshIntervalSec: r.refreshIntervalSec,
  };
}

/**
 * Parse the `orientation` query param. Defaults to 'landscape' when missing
 * or unrecognized — keeps firmware's URL trivial for the common case.
 */
export function parseOrientation(raw: string | null | undefined): Orientation {
  return raw === 'portrait' ? 'portrait' : 'landscape';
}
