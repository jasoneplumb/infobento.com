/**
 * Reactive state management for the InfoBento box editor.
 *
 * Single-display model: one preview, one editor column.
 * setState() triggers a synchronous re-render of every panel.
 */

import type {
  BentoBoxType,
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
} from '@infobento/core';
import { DEFAULT_STOCK_DURATION, DEVICE_PROFILES, DEFAULT_PROFILE_ID } from '@infobento/core';
import { DEFAULT_REFRESHES_PER_DAY, MAX_REFRESHES_PER_DAY } from '@infobento/core';
import { validateBentoConfig } from '@infobento/core';
import type { DeviceProfilePreset, BentoConfig } from '@infobento/core';
// config-map ↔ state form a runtime-only cycle: these are invoked from
// exportJSON/loadConfig, never at module init, so the static import is safe.
import { toBentoConfig, fromBentoConfig } from './config-map';

// -- Editor box model (UI-local, not the core BentoBox type) ---------------

export interface TextConfig {
  content: string;
}

export interface CountdownConfig {
  date: string;
  countdownLabel: string;
}

export interface WeatherConfig {
  city: string;
  data?: WeatherData;
}

export interface ForecastConfig {
  city: string;
  /** Number of upcoming hours to fetch/render (1–24, default 3). */
  hours?: number;
  entries?: ForecastEntry[];
}

export interface Forecast3DConfig {
  city: string;
  /** Number of upcoming days to fetch/render (1–20, default 3). */
  days?: number;
  entries?: Forecast3DEntry[];
}

export interface QRConfig {
  url: string;
}

export interface QuoteConfig {
  content: string;
  author: string;
  tags?: string;
}

export interface DateConfig {
  /** Optional location so the date renders in the device's local timezone (#168). */
  city?: string;
  showYearProgress?: boolean;
}

export interface MoonConfig {
  _placeholder: string;
}

export interface SunConfig {
  city: string;
  data?: SunData;
}

export interface AQIConfig {
  city: string;
  data?: AQIData;
}

export interface UVConfig {
  city: string;
  data?: UVData;
}

export interface PollenConfig {
  city: string;
  data?: PollenData;
}

export interface ProgressConfig {
  progressLabel: string;
  startDate: string;
  endDate: string;
}

export interface HoroscopeConfig {
  sign: string;
  content: string;
  date: string;
}

export interface OnThisDayConfig {
  content: string;
  year?: string;
  category: string; // events | births | deaths | holidays | all
}

export interface StocksConfig {
  symbol: string;
  duration?: StockDuration;
  data?: StockData;
}

export interface HolidaysConfig {
  city: string;
  data?: HolidayData;
}

export type EditorBoxConfig =
  | TextConfig
  | CountdownConfig
  | WeatherConfig
  | ForecastConfig
  | Forecast3DConfig
  | QRConfig
  | QuoteConfig
  | DateConfig
  | MoonConfig
  | SunConfig
  | AQIConfig
  | UVConfig
  | PollenConfig
  | ProgressConfig
  | HoroscopeConfig
  | OnThisDayConfig
  | StocksConfig
  | HolidaysConfig;

export type EditorBoxType = Extract<
  BentoBoxType,
  | 'text'
  | 'countdown'
  | 'weather'
  | 'forecast'
  | 'forecast3d'
  | 'qr'
  | 'quote'
  | 'date'
  | 'moon'
  | 'sun'
  | 'aqi'
  | 'uv'
  | 'pollen'
  | 'progress'
  | 'horoscope'
  | 'onthisday'
  | 'stocks'
  | 'holidays'
>;

export interface EditorBox {
  id: number;
  type: EditorBoxType;
  label: string;
  config: EditorBoxConfig;
  split?: 'left' | 'right';
  /** Left-box width % (divider position), 20–80, default 50. */
  splitRatio?: number;
}

export interface EditorState {
  boxes: EditorBox[];
  showHeaders: boolean;
  fontSize: number;
  /** Body font weight (0.1–0.9 → Inter static weight 100–900). */
  fontWeight: number;
  cornerRadius: number;
  padding: number;
  /** Scheduled data refreshes per day (0=off … MAX_REFRESHES_PER_DAY≈15s). */
  refreshesPerDay: number;
  profileId: string;
  /** Temperature unit for weather/forecast displays (derived from IP locale). */
  tempUnit: 'F' | 'C';
  /** True when location rows were filled with the UTC+0 fallback guess (#183). */
  locationIsFallback: boolean;
}

// -- UID generator ----------------------------------------------------------

let _nextId = 1;
function uid(): number {
  return _nextId++;
}

// -- Config defaults & labels -----------------------------------------------

const DEFAULTS: Record<EditorBoxType, () => EditorBoxConfig> = {
  text: () => ({ content: '' }),
  countdown: () => ({ date: '', countdownLabel: '' }),
  weather: () => ({ city: '' }),
  forecast: () => ({ city: '', hours: 3 }),
  forecast3d: () => ({ city: '', days: 3 }),
  qr: () => ({ url: '' }),
  quote: () => ({ content: '', author: '' }),
  date: () => ({ _placeholder: '' }),
  moon: () => ({ _placeholder: '' }),
  sun: () => ({ city: '' }),
  aqi: () => ({ city: '' }),
  uv: () => ({ city: '' }),
  pollen: () => ({ city: '' }),
  progress: () => ({ progressLabel: 'Year', startDate: '', endDate: '' }),
  horoscope: () => ({ sign: '', content: '', date: '' }),
  onthisday: () => ({ content: '', category: 'events' }),
  stocks: () => ({ symbol: '', duration: DEFAULT_STOCK_DURATION }),
  holidays: () => ({ city: '' }),
};

export const BOX_TYPE_LABELS: Record<EditorBoxType, string> = {
  text: 'Text',
  countdown: 'Countdown',
  weather: 'Weather',
  forecast: 'Hourly Forecast',
  forecast3d: 'Daily Forecast',
  qr: 'QR Code',
  quote: 'Quote',
  date: 'Date',
  moon: 'Moon Phase',
  sun: 'Sunrise/Sunset',
  aqi: 'Air Quality',
  uv: 'UV Index',
  pollen: 'Pollen',
  progress: 'Progress',
  horoscope: 'Horoscope',
  onthisday: 'On This Day',
  stocks: 'Stocks',
  holidays: 'Public Holidays',
};

/**
 * Add-palette chips grouped by theme so related box types are easy to find.
 * Every EditorBoxType appears in exactly one group, in display order.
 */
export const CHIP_GROUPS: ReadonlyArray<{
  readonly label: string;
  readonly types: readonly EditorBoxType[];
}> = [
  {
    label: 'Weather & Sky',
    types: ['weather', 'forecast', 'forecast3d', 'aqi', 'uv', 'pollen', 'moon', 'sun'],
  },
  { label: 'Time & Dates', types: ['date', 'countdown', 'progress', 'holidays'] },
  { label: 'Markets', types: ['stocks'] },
  { label: 'Fun & Discovery', types: ['quote', 'horoscope', 'onthisday'] },
  { label: 'Utility', types: ['text', 'qr'] },
];

// -- Default box set --------------------------------------------------------

/**
 * First-time-user default layout (Round 12 Q4 decision, 2026-04-25).
 * 5 boxes, zero config required, no wizard:
 *   1. [Date | Weather]  merged top row
 *   2. Daily Forecast    full width
 *   3. Quote             full width
 *   4. On This Day       full width
 * All input fields empty → forms auto-fetch on first render. IP-based
 * detection (geolocation.ts:ensureLocationDefault) fills the city.
 */
function defaultBoxes(): EditorBox[] {
  return [
    {
      id: uid(),
      type: 'date',
      label: 'Date',
      config: { city: '' } as DateConfig,
      split: 'left',
    },
    {
      id: uid(),
      type: 'weather',
      label: 'Weather',
      config: { city: '' } as WeatherConfig,
      split: 'right',
    },
    {
      id: uid(),
      type: 'forecast3d',
      label: 'Daily Forecast',
      config: { city: '', days: 3 } as Forecast3DConfig,
    },
    {
      id: uid(),
      type: 'quote',
      label: 'Quote',
      config: { content: '', author: '' } as QuoteConfig,
    },
    {
      id: uid(),
      type: 'onthisday',
      label: 'On This Day',
      config: { content: '', category: 'events' } as OnThisDayConfig,
    },
  ];
}

// -- State + render callback ------------------------------------------------

const DEFAULT_FONT_SIZE = 38;
const DEFAULT_FONT_WEIGHT = 0.4; // Inter Regular (400)
const DEFAULT_CORNER_RADIUS = 3;
const DEFAULT_PADDING = 4;

/** Clamp a font weight to the slider's [0.1, 0.9] range AND snap it to the 0.1
 *  step grid, so externally-edited values stay consistent with the slider, the
 *  `multipleOf(0.1)` API contract, and the renderer's `snapWeight`. */
const clampFontWeight = (v: number): number =>
  Math.round(Math.max(0.1, Math.min(0.9, v)) * 10) / 10;

/** Clamp a corner-radius level to the stepper's [0, 7] range. */
const clampCornerRadius = (v: number): number => Math.max(0, Math.min(7, v));

/** Clamp refreshes-per-day to an integer in [0, MAX_REFRESHES_PER_DAY]. */
const clampRefreshesPerDay = (v: number): number =>
  Math.max(0, Math.min(MAX_REFRESHES_PER_DAY, Math.floor(v)));

const clampFontSize = (v: number): number => Math.max(8, Math.min(42, v));
const clampPadding = (v: number): number => Math.max(0, Math.min(10, v));

/** The eInk settings that shape a frame: the controls under the preview, bar Refresh. */
export interface DisplaySettings {
  fontSize: number;
  fontWeight: number;
  cornerRadius: number;
  padding: number;
  showHeaders: boolean;
}

const state: EditorState = {
  boxes: defaultBoxes(),
  showHeaders: false,
  fontSize: DEFAULT_FONT_SIZE,
  fontWeight: DEFAULT_FONT_WEIGHT,
  cornerRadius: DEFAULT_CORNER_RADIUS,
  padding: DEFAULT_PADDING,
  refreshesPerDay: DEFAULT_REFRESHES_PER_DAY,
  profileId: DEFAULT_PROFILE_ID,
  tempUnit: 'F',
  locationIsFallback: false,
};

// Location-dependent rows share one location; a new one defaults to it.
export const LOCATION_TYPES: ReadonlySet<EditorBoxType> = new Set([
  'weather',
  'forecast',
  'forecast3d',
  'sun',
  'aqi',
  'uv',
  'pollen',
  'holidays',
]);

// Box types whose city is optional but still location-parameterized (#183).
export const OPTIONAL_LOCATION_TYPES: ReadonlySet<EditorBoxType> = new Set(['date']);

/**
 * Every box type that can be parameterized by location — THE canonical set.
 * Detection and the UTC+0 fallback both derive from it, so adding a future
 * location-parameterized type means touching only the sets above.
 */
export const LOCATION_PARAM_TYPES: ReadonlySet<EditorBoxType> = new Set([
  ...LOCATION_TYPES,
  ...OPTIONAL_LOCATION_TYPES,
]);

/**
 * The UTC+0 default city applied when no location can be detected (#183).
 * A guess, not a confirmed location: it is never recorded via noteLocation,
 * and rows still holding it are replaced by a later successful detection.
 */
export const FALLBACK_LOCATION = 'London, UK';

// Most recently set city (from detection, the location button, or typing).
let lastKnownLocation = '';

/** The location currently in use: any populated location row, else the last set. */
export function getKnownLocation(): string {
  for (const box of state.boxes) {
    if (LOCATION_TYPES.has(box.type)) {
      const city = (box.config as { city?: string }).city;
      if (city && city.trim()) return city;
    }
  }
  return lastKnownLocation;
}

/** Record a detected/used location so new location rows can default to it. */
export function noteLocation(city: string): void {
  if (!city.trim()) return;
  lastKnownLocation = city;
  // A real location supersedes the UTC+0 guess (#183).
  setLocationFallback(false);
}

let _renderFn: (() => void) | null = null;
let _previewFn: (() => void) | null = null;

/** Register the full render function (called once at init) */
export function onRender(fn: () => void): void {
  _renderFn = fn;
}

/** Register the preview-only render function */
export function onPreviewRender(fn: () => void): void {
  _previewFn = fn;
}

// -- Persistence mode (local vs cloud, issue #76) ---------------------------
//
// Default is 'local': every state change writes to localStorage, exactly as
// before. When a signed-in user selects a paired device, the editor switches to
// 'cloud': changes are pushed to PUT /api/device/<id>/config (debounced by the
// registered cloud saver) and localStorage is left UNTOUCHED, so the user's
// local "tinkering" buffer survives intact and is restored on sign-out.

export type PersistenceMode = 'local' | 'cloud';

/** The device the editor is saving to. `label` is for display (the pair code). */
export interface ActiveDevice {
  id: string;
  label?: string;
}

// Cloud mode is exactly "a device is active"; the mode is derived, not stored.
let _activeDevice: ActiveDevice | null = null;
let _cloudPersistFn: (() => void) | null = null;
let _persistenceChangeFn: (() => void) | null = null;
// Set while applying a config loaded FROM the cloud, so the load doesn't
// immediately echo back as a save.
let _suppressPersist = false;

/** Register the (debounced) cloud-save function used in cloud mode. */
export function onCloudPersist(fn: () => void): void {
  _cloudPersistFn = fn;
}

/**
 * Register a callback fired whenever the persistence mode or active device
 * changes, so the UI can show where edits are going (#284).
 */
export function onPersistenceChange(fn: () => void): void {
  _persistenceChangeFn = fn;
}

export function getPersistenceMode(): PersistenceMode {
  return _activeDevice ? 'cloud' : 'local';
}

export function getActiveDeviceId(): string | null {
  return _activeDevice?.id ?? null;
}

export function getActiveDevice(): ActiveDevice | null {
  return _activeDevice ? { ..._activeDevice } : null;
}

// -- Remembered device (#284) -------------------------------------------------
//
// The active device used to live only in memory, so a reload silently dropped
// the editor back to local mode and edits stopped reaching the device. The
// selection is now mirrored to localStorage by the two mode transitions below,
// and cloud.ts re-selects it on load. Only the choice is stored — never config.

const ACTIVE_DEVICE_KEY = 'infobento-active-device';

/** The device selected before the last reload, if any (not yet re-verified). */
export function getRememberedDevice(): ActiveDevice | null {
  try {
    const raw = localStorage.getItem(ACTIVE_DEVICE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { id, label } = parsed as Record<string, unknown>;
    if (typeof id !== 'string' || id === '') return null;
    return typeof label === 'string' ? { id, label } : { id };
  } catch {
    return null;
  }
}

/** Drop the remembered device, e.g. once the server says it is no longer ours. */
export function forgetRememberedDevice(): void {
  try {
    localStorage.removeItem(ACTIVE_DEVICE_KEY);
  } catch {
    // Storage unavailable — nothing was remembered either.
  }
}

function rememberDevice(device: ActiveDevice): void {
  try {
    localStorage.setItem(ACTIVE_DEVICE_KEY, JSON.stringify(device));
  } catch {
    // Storage full or unavailable — the selection just won't survive a reload.
  }
}

export interface CloudModeOptions {
  /** A config the caller already fetched; applied without a save-back. */
  seed?: unknown;
  /** Human-readable device name for the UI (the pair code, never the id). */
  label?: string;
}

/**
 * Switch to cloud persistence for `deviceId`. Subsequent edits push to the
 * device's server-side config instead of localStorage. The local buffer is not
 * written or cleared. Optionally seeds the editor from a config the caller
 * already fetched (applied without triggering a redundant save-back).
 */
export function enterCloudMode(deviceId: string, opts: CloudModeOptions = {}): void {
  // No `label` key at all when there is none, matching getRememberedDevice().
  _activeDevice = opts.label === undefined ? { id: deviceId } : { id: deviceId, label: opts.label };
  rememberDevice(_activeDevice);
  // Preview the device as it will actually render (#283).
  state.profileId = DEFAULT_PROFILE_ID;
  if (opts.seed !== undefined) {
    _suppressPersist = true;
    try {
      loadConfig(opts.seed);
    } finally {
      _suppressPersist = false;
    }
  }
  _persistenceChangeFn?.();
}

/**
 * Leave cloud mode and restore the local-only editor. Reloads the preserved
 * localStorage buffer into the editor so the user's pre-sign-in work reappears
 * exactly as they left it (sign-out must not lose the local edits buffer).
 * Also forgets the remembered device, so the next load starts local too —
 * unless `forgetDevice` is false: an expired session says nothing about who
 * owns the device, so the selection should come back after signing in again.
 */
export function exitToLocalMode({ forgetDevice = true }: { forgetDevice?: boolean } = {}): void {
  _activeDevice = null;
  if (forgetDevice) forgetRememberedDevice();
  state.profileId = DEFAULT_PROFILE_ID;
  // Restore the untouched local buffer; if there was none, keep current boxes.
  _suppressPersist = true;
  try {
    loadFromLocalStorage();
  } finally {
    _suppressPersist = false;
  }
  _renderFn?.();
  _persistenceChangeFn?.();
}

/** Test-only: reset persistence mode/hooks between cases. Also clear localStorage:
 *  `views` is emptied in memory only, not reloaded from what was saved. */
export function _resetPersistenceForTesting(): void {
  state.profileId = DEFAULT_PROFILE_ID;
  views = {};
  _activeDevice = null;
  _cloudPersistFn = null;
  _persistenceChangeFn = null;
  _suppressPersist = false;
  forgetRememberedDevice();
}

/** Persist current state via the active mode (localStorage or cloud). */
function persist(): void {
  if (_suppressPersist) return;
  if (_activeDevice) {
    _cloudPersistFn?.();
  } else {
    persistToLocalStorage();
  }
}

/** Read the current boxes */
export function getBoxes(): EditorBox[] {
  return state.boxes;
}

/** Mutate state and trigger a full re-render */
export function setState(mutate: (s: EditorState) => void): void {
  mutate(state);
  persist();
  _renderFn?.();
}

/** Trigger preview-only re-render (for live typing without full DOM rebuild) */
function renderPreview(): void {
  _previewFn?.();
}

// -- Box lookup -------------------------------------------------------------

function findBox(id: number): EditorBox | undefined {
  return state.boxes.find((b) => b.id === id);
}

// -- Actions ----------------------------------------------------------------

export function addBox(type: EditorBoxType): void {
  setState(() => {
    const config = DEFAULTS[type]();
    // Location-dependent rows default to the user's current location so they
    // work out of the box (the config form auto-fetches data on render).
    if (LOCATION_TYPES.has(type)) {
      const loc = getKnownLocation();
      if (loc) (config as unknown as { city: string }).city = loc;
    }
    state.boxes.push({
      id: uid(),
      type,
      label: BOX_TYPE_LABELS[type],
      config,
    });
  });
}

/**
 * Change a box's type in place. Preserves layout (split partner, splitRatio,
 * ordering) and resets `config` to the new type's defaults.
 * The label is overwritten with the new default only if the user has not
 * customized it (i.e. it still matches the old type's default label) —
 * a custom label like "Today" survives a type swap.
 */
export function changeBoxType(id: number, newType: EditorBoxType): void {
  // Guard outside setState so a no-op self-swap doesn't trigger a
  // localStorage write + full re-render. (The browser's change event won't
  // fire for same-option reselection, but a programmatic call could.)
  const box = findBox(id);
  if (!box || box.type === newType) return;
  setState(() => {
    const wasDefaultLabel = box.label === BOX_TYPE_LABELS[box.type];
    box.type = newType;
    box.config = DEFAULTS[newType]();
    if (wasDefaultLabel) box.label = BOX_TYPE_LABELS[newType];
  });
}

export function removeBox(id: number): void {
  setState(() => {
    const idx = state.boxes.findIndex((b) => b.id === id);
    if (idx < 0) return;
    const box = state.boxes[idx];
    state.boxes.splice(idx, 1);
    // Clear orphaned split partner
    if (box?.split === 'left') {
      const partner = state.boxes[idx]; // next box shifted into this position
      if (partner?.split === 'right') delete partner.split;
    } else if (box?.split === 'right') {
      const partner = state.boxes[idx - 1];
      if (partner?.split === 'left') delete partner.split;
    }
  });
}

export function moveBox(id: number, dir: -1 | 1): void {
  setState(() => {
    const idx = state.boxes.findIndex((b) => b.id === id);
    if (idx < 0) return;
    const box = state.boxes[idx];
    if (!box) return;

    // If part of a pair, move both as a unit
    if (box.split === 'left' || box.split === 'right') {
      const leftIdx = box.split === 'left' ? idx : idx - 1;
      const rightIdx = leftIdx + 1;
      if (leftIdx < 0 || rightIdx >= state.boxes.length) return;

      if (dir === -1 && leftIdx === 0) return;
      if (dir === 1 && rightIdx >= state.boxes.length - 1) return;

      // Extract the pair
      const pair = state.boxes.splice(leftIdx, 2);
      // Insert at new position
      const insertAt = dir === -1 ? leftIdx - 1 : leftIdx + 1;
      state.boxes.splice(insertAt, 0, ...pair);
      return;
    }

    const target = idx + dir;
    if (target < 0 || target >= state.boxes.length) return;
    const next = state.boxes[target];
    if (next === undefined) return;

    // If the swap target is part of a split pair, jump over the entire pair
    // instead of swapping into it (which would orphan the pair's split markers).
    if (next.split === 'left' || next.split === 'right') {
      const pairLeftIdx = next.split === 'left' ? target : target - 1;
      const pairRightIdx = pairLeftIdx + 1;
      const insertBefore = dir === -1 ? pairLeftIdx : pairRightIdx + 1;
      state.boxes.splice(idx, 1);
      const adjustedInsert = idx < insertBefore ? insertBefore - 1 : insertBefore;
      state.boxes.splice(adjustedInsert, 0, box);
      return;
    }

    state.boxes[idx] = next;
    state.boxes[target] = box;
  });
}

export function mergeBoxes(topId: number, bottomId: number): void {
  setState(() => {
    const topIdx = state.boxes.findIndex((b) => b.id === topId);
    const bottomIdx = state.boxes.findIndex((b) => b.id === bottomId);
    if (topIdx < 0 || bottomIdx < 0) return;
    // Ensure adjacency
    if (bottomIdx !== topIdx + 1) {
      const [bottomBox] = state.boxes.splice(bottomIdx, 1);
      if (!bottomBox) return;
      state.boxes.splice(topIdx + 1, 0, bottomBox);
    }
    const left = state.boxes[topIdx];
    const right = state.boxes[topIdx + 1];
    if (left) left.split = 'left';
    if (right) right.split = 'right';
  });
}

export function splitBoxes(leftId: number): void {
  setState(() => {
    const idx = state.boxes.findIndex((b) => b.id === leftId);
    if (idx < 0) return;
    const left = state.boxes[idx];
    const right = state.boxes[idx + 1];
    if (left) delete left.split;
    if (right?.split === 'right') delete right.split;
  });
}

/** Set the divider position of a split pair (left-box width %, clamped 20–80). */
export function setSplitRatio(id: number, ratio: number): void {
  setState(() => {
    const box = findBox(id);
    if (!box) return;
    box.splitRatio = Math.min(80, Math.max(20, Math.round(ratio)));
  });
}

export function updateConfig(id: number, key: string, value: string | number | boolean): void {
  const box = findBox(id);
  if (!box) return;
  (box.config as unknown as Record<string, string | number | boolean>)[key] = value;
  // Remember the latest location so newly-added location rows can default to it.
  if (key === 'city' && typeof value === 'string' && value.trim()) lastKnownLocation = value;
  renderPreview();
  // Must persist: this is the path every in-row field edit takes (checkboxes,
  // text inputs, selects). Without it the preview updated but the value never
  // reached localStorage or the device — the config came back from the server
  // with the key simply absent (#192). Cloud saves are debounced in cloud.ts,
  // so calling this per keystroke schedules one PUT, not one per character.
  persist();
}

/** In-row list edits — does not rebuild the form (keeps input focus). */
export function updateConfigList<T>(id: number, key: string, items: T[]): void {
  const box = findBox(id);
  if (!box) return;
  (box.config as unknown as Record<string, T[]>)[key] = items;
  renderPreview();
  persist(); // same silent-drop bug as updateConfig (#192)
}

export function updateWeatherData(id: number, data: WeatherData): void {
  const box = findBox(id);
  if (!box || box.type !== 'weather') return;
  (box.config as WeatherConfig).data = data;
  persist();
  renderPreview();
}

export function updateForecastEntries(id: number, entries: ForecastEntry[]): void {
  const box = findBox(id);
  if (!box || box.type !== 'forecast') return;
  (box.config as ForecastConfig).entries = entries;
  persist();
  renderPreview();
}

export function updateForecast3DEntries(id: number, entries: Forecast3DEntry[]): void {
  const box = findBox(id);
  if (!box || box.type !== 'forecast3d') return;
  (box.config as Forecast3DConfig).entries = entries;
  persist();
  renderPreview();
}

export function updateSunData(id: number, data: SunData): void {
  const box = findBox(id);
  if (!box || box.type !== 'sun') return;
  (box.config as SunConfig).data = data;
  persist();
  renderPreview();
}

export function updateUVData(id: number, data: UVData): void {
  const box = findBox(id);
  if (!box || box.type !== 'uv') return;
  (box.config as UVConfig).data = data;
  persist();
  renderPreview();
}

export function updatePollenData(id: number, data: PollenData): void {
  const box = findBox(id);
  if (!box || box.type !== 'pollen') return;
  (box.config as PollenConfig).data = data;
  persist();
  renderPreview();
}

export function updateAQIData(id: number, data: AQIData): void {
  const box = findBox(id);
  if (!box || box.type !== 'aqi') return;
  (box.config as AQIConfig).data = data;
  persist();
  renderPreview();
}

export function updateStocksData(id: number, data: StockData): void {
  const box = findBox(id);
  if (!box || box.type !== 'stocks') return;
  (box.config as StocksConfig).data = data;
  persist();
  renderPreview();
}

export function updateHolidaysData(id: number, data: HolidayData): void {
  const box = findBox(id);
  if (!box || box.type !== 'holidays') return;
  (box.config as HolidaysConfig).data = data;
  persist();
  renderPreview();
}

export function updateLabel(id: number, value: string): void {
  const box = findBox(id);
  if (!box) return;
  box.label = value;
  renderPreview();
  // Third instance of the #192 silent-drop bug: renaming a box and changing
  // nothing else lost the rename on reload. A sweep of every exported mutator
  // confirms this was the last one missing persistence.
  persist();
}

// -- Per-Display settings -----------------------------------------------------
//
// Each Display remembers its eInk settings (font size and weight, corners, padding,
// box headers) and whether it previews in landscape; the Refresh interval is global.
//
// The device target (DEFAULT_PROFILE_ID) keeps its eInk settings in `state`: they are
// part of the saved config, so they persist and sync like every other edit. Each
// other Display keeps its own as a view preference, persisted under its own
// localStorage key in both local and cloud mode, and never part of a save or export,
// so previewing another panel can't reach a device (#283). A Display with no
// settings of its own follows the target's until one is edited. Landscape is a view
// preference for every Display, the target included, and never part of a config.

const DISPLAY_SETTINGS_KEY = 'infobento-display-settings';
/** The one global landscape preference of earlier versions: seeds a Display with none. */
const LEGACY_LANDSCAPE_KEY = 'infobento-landscape';

interface DisplayView {
  /** The Display's own eInk settings; absent = follow the target's. Never set for the target. */
  settings?: DisplaySettings;
  landscape?: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** What has been edited so far, by profile id. */
let views: Record<string, DisplayView> = loadViews();

function normalizeSettings(raw: Record<string, unknown>): DisplaySettings {
  const num = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return {
    fontSize: clampFontSize(num(raw['fontSize'], DEFAULT_FONT_SIZE)),
    fontWeight: clampFontWeight(num(raw['fontWeight'], DEFAULT_FONT_WEIGHT)),
    cornerRadius: clampCornerRadius(num(raw['cornerRadius'], DEFAULT_CORNER_RADIUS)),
    padding: clampPadding(num(raw['padding'], DEFAULT_PADDING)),
    showHeaders: typeof raw['showHeaders'] === 'boolean' ? raw['showHeaders'] : false,
  };
}

function loadViews(): Record<string, DisplayView> {
  const loaded: Record<string, DisplayView> = {};
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(DISPLAY_SETTINGS_KEY) ?? 'null');
    if (!isRecord(raw)) return loaded;
    for (const profile of DEVICE_PROFILES) {
      const entry = raw[profile.id];
      if (!isRecord(entry)) continue;
      const view: DisplayView = {};
      if (typeof entry['landscape'] === 'boolean') view.landscape = entry['landscape'];
      if (profile.id !== DEFAULT_PROFILE_ID && isRecord(entry['settings'])) {
        view.settings = normalizeSettings(entry['settings']);
      }
      loaded[profile.id] = view;
    }
  } catch {
    // Unreadable or unavailable storage: every Display starts from the defaults.
  }
  return loaded;
}

function saveViews(): void {
  try {
    localStorage.setItem(DISPLAY_SETTINGS_KEY, JSON.stringify(views));
  } catch {
    // Storage full or unavailable — the settings just won't survive a reload.
  }
}

/** The eInk settings used to render the given Display. */
export function getDisplaySettings(profileId: string): DisplaySettings {
  if (profileId === DEFAULT_PROFILE_ID) {
    return {
      fontSize: state.fontSize,
      fontWeight: state.fontWeight,
      cornerRadius: state.cornerRadius,
      padding: state.padding,
      showHeaders: state.showHeaders,
    };
  }
  return { ...(views[profileId]?.settings ?? getDisplaySettings(DEFAULT_PROFILE_ID)) };
}

/** Apply an edit to the selected Display's settings. */
function updateActiveSettings(patch: Partial<DisplaySettings>): void {
  const id = getDeviceProfile().id;
  if (id === DEFAULT_PROFILE_ID) {
    Object.assign(state, patch);
    persist();
  } else {
    views[id] = { ...views[id], settings: { ...getDisplaySettings(id), ...patch } };
    saveViews();
  }
  renderPreview();
}

// The getters and setters below act on the selected Display.

export function getShowHeaders(): boolean {
  return getDisplaySettings(getDeviceProfile().id).showHeaders;
}

export function setShowHeaders(value: boolean): void {
  updateActiveSettings({ showHeaders: value });
}

export function getFontSize(): number {
  return getDisplaySettings(getDeviceProfile().id).fontSize;
}

export function setFontSize(value: number): void {
  updateActiveSettings({ fontSize: clampFontSize(value) });
}

/** Body font weight (0.1–0.9 → Inter static weight 100–900). */
export function getFontWeight(): number {
  return getDisplaySettings(getDeviceProfile().id).fontWeight;
}

export function setFontWeight(value: number): void {
  updateActiveSettings({ fontWeight: clampFontWeight(value) });
}

export function getCornerRadius(): number {
  return getDisplaySettings(getDeviceProfile().id).cornerRadius;
}

export function setCornerRadius(value: number): void {
  updateActiveSettings({ cornerRadius: clampCornerRadius(value) });
}

export function getPadding(): number {
  return getDisplaySettings(getDeviceProfile().id).padding;
}

export function setPadding(value: number): void {
  updateActiveSettings({ padding: clampPadding(value) });
}

/** Whether the selected Display previews in landscape (defaults to landscape). */
export function getLandscape(): boolean {
  return views[getDeviceProfile().id]?.landscape ?? LEGACY_LANDSCAPE;
}

/** Stores the choice only. The preview swaps the image it already has
 *  (setPreviewOrientation), so no re-render or refetch is needed here. */
export function setLandscape(value: boolean): void {
  const id = getDeviceProfile().id;
  views[id] = { ...views[id], landscape: value };
  saveViews();
}

/** The earlier global preference, read once at load: only a Display with no choice of its own uses it. */
const LEGACY_LANDSCAPE = ((): boolean => {
  try {
    const saved = localStorage.getItem(LEGACY_LANDSCAPE_KEY);
    return saved === null ? true : saved === 'true';
  } catch {
    return true; // storage unavailable — fall back to the landscape default
  }
})();

/** Scheduled data refreshes per day (0 = off). Interval = 86400 / value. */
export function getRefreshesPerDay(): number {
  return state.refreshesPerDay;
}

export function setRefreshesPerDay(value: number): void {
  state.refreshesPerDay = clampRefreshesPerDay(value);
  persist();
  renderPreview();
}

/** The selected display profile (resolution the simulator renders at). */
export function getDeviceProfile(): DeviceProfilePreset {
  return (
    DEVICE_PROFILES.find((p) => p.id === state.profileId) ??
    DEVICE_PROFILES.find((p) => p.id === DEFAULT_PROFILE_ID) ??
    DEVICE_PROFILES[0]
  );
}

export function setDeviceProfile(id: string): void {
  if (DEVICE_PROFILES.some((p) => p.id === id)) {
    // Preview-only (#283): nothing saved or sent to a device depends on it,
    // so there is nothing to persist.
    state.profileId = id;
    renderPreview();
  }
}

/** The temperature unit (F/C) used by weather & forecast boxes. */
export function getTempUnit(): 'F' | 'C' {
  return state.tempUnit;
}

/** Set the temperature unit (typically from IP-locale detection). */
export function setTempUnit(unit: 'F' | 'C'): void {
  if (state.tempUnit === unit) return;
  state.tempUnit = unit;
  persist();
  renderPreview();
}

/** Whether location rows currently hold the UTC+0 fallback guess (#183). */
export function isLocationFallback(): boolean {
  return state.locationIsFallback;
}

/** Mark (or clear) the location-is-a-guess flag; persisted so a later visit retries detection. */
export function setLocationFallback(value: boolean): void {
  if (state.locationIsFallback === value) return;
  state.locationIsFallback = value;
  persist();
}

// -- LocalStorage persistence -----------------------------------------------

const STORAGE_KEY = 'infobento-config';

/** Serialize boxes for persistence and export, including merged-row markers. */
export function serializeBoxes(boxes: EditorBox[]) {
  return boxes.map((b) => ({
    type: b.type,
    label: b.label,
    config: { ...b.config },
    ...(b.split ? { split: b.split } : {}),
    ...(b.splitRatio && b.splitRatio !== 50 ? { splitRatio: b.splitRatio } : {}),
  }));
}

function persistToLocalStorage(): void {
  try {
    const data = {
      version: 2,
      boxes: serializeBoxes(state.boxes),
      showHeaders: state.showHeaders,
      fontSize: state.fontSize,
      fontWeight: state.fontWeight,
      cornerRadius: state.cornerRadius,
      padding: state.padding,
      refreshesPerDay: state.refreshesPerDay,
      tempUnit: state.tempUnit,
      locationIsFallback: state.locationIsFallback,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Storage full or unavailable — silently ignore
  }
}

/**
 * Box types this build knows how to render and edit. Derived from
 * BOX_TYPE_LABELS so it can never drift from the editor's own type list.
 */
const KNOWN_BOX_TYPES: ReadonlySet<string> = new Set(Object.keys(BOX_TYPE_LABELS));

/**
 * intent: Narrow one raw array element to something with a known box type
 * method: Explicit object + string checks before the Set lookup
 * why: The input is untrusted JSON (localStorage, a device's stored config, an
 *   imported file), so an element can be null or a primitive. Reading `.type`
 *   off those throws, and the BentoConfig call site sits upstream of Zod, which
 *   used to absorb any element shape. A TypeScript cast would not help — it is
 *   erased at runtime.
 */
function hasKnownBoxType(box: unknown): box is { type: string } {
  if (typeof box !== 'object' || box === null) return false;
  const type: unknown = (box as { type?: unknown }).type;
  return typeof type === 'string' && KNOWN_BOX_TYPES.has(type);
}

/**
 * intent: Drop boxes whose type this build no longer knows
 * method: Filter against KNOWN_BOX_TYPES via the hasKnownBoxType guard
 * why: A config saved before a box type was removed still names it. Left in,
 *   one stale box takes down everything around it — Zod rejects the whole
 *   config on the device-config path, and `formBuilders[type]` is undefined on
 *   the localStorage path, so buildConfigForm throws. Dropping the stale box
 *   loses only that box.
 */
export function dropUnknownBoxTypes<T extends { type: string }>(boxes: readonly unknown[]): T[] {
  return boxes.filter(hasKnownBoxType) as T[];
}

function hydrateBoxes(
  raw: Array<{
    type: string;
    label: string;
    config: Record<string, string>;
    split?: string;
    splitRatio?: number;
  }>,
): EditorBox[] {
  // Runs for BOTH loadConfig paths. The version-2 path (localStorage restore,
  // file import) reaches here directly and never passes the BentoConfig
  // pre-filter, so this is the only guard standing between a stale box type and
  // `formBuilders[type]` being undefined in buildConfigForm.
  const boxes: EditorBox[] = dropUnknownBoxTypes<(typeof raw)[number]>(raw).map((b) => {
    // config comes from persisted JSON as a flat string map; the runtime shape
    // matches one of the EditorBoxConfig union members it was serialized from, so
    // narrow through `unknown` at this deserialization boundary.
    const box: EditorBox = {
      id: uid(),
      type: b.type as EditorBoxType,
      label: b.label,
      config: { ...b.config } as unknown as EditorBoxConfig,
    };
    if (b.split === 'left' || b.split === 'right') box.split = b.split;
    // Migrate legacy enum ratios (1/2/3) → percentages; accept raw % too.
    const sr = b.splitRatio;
    const pct = sr === 1 ? 33 : sr === 2 ? 50 : sr === 3 ? 67 : typeof sr === 'number' ? sr : 50;
    const clamped = Math.min(80, Math.max(20, Math.round(pct)));
    if (clamped !== 50) box.splitRatio = clamped;
    return box;
  });
  migrateCountryCodeHolidays(boxes);
  // Repair orphaned split markers from older bug where reordering split pairs.
  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i];
    if (!box) continue;
    if (box.split === 'left' && boxes[i + 1]?.split !== 'right') {
      delete box.split;
    } else if (box.split === 'right' && boxes[i - 1]?.split !== 'left') {
      delete box.split;
    }
  }
  return boxes;
}

/**
 * The location a pre-#358 holidays row's country code becomes: the country's
 * English name ("GB" -> "United Kingdom"), which geocodes back to the same
 * country, so each row keeps its own country. '' for anything that is not a
 * known 2-letter region code.
 */
export function legacyHolidaysLocation(code: unknown): string {
  if (typeof code !== 'string') return '';
  const trimmed = code.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(trimmed)) return '';
  return new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' }).of(trimmed) ?? '';
}

/**
 * Holidays rows saved before #358 hold a `countryCode` and no location. Rows
 * loaded from a device config are converted by fromBentoBox; a localStorage copy
 * reaches here with the code still on it. Either way a row with a code gets
 * the country's name as its location (keeping its `data`, which is for that same
 * country), and the code is dropped: the editor writes locations only.
 *
 * A row with neither a location nor a code (the schema refuses to save one, so
 * this is rare) gets the location the incoming rows use, else the one the
 * editor already knows: the current layout's rows, then the last location set.
 * That covers a cloud/pairing/import load after startup detection has run. If
 * no location is known anywhere, the row stays blank until startup detection
 * (ensureLocationDefault) next fills empty location rows. Mutates `boxes`.
 */
function migrateCountryCodeHolidays(boxes: EditorBox[]): void {
  const cityOf = (box: EditorBox): string => {
    const city = (box.config as { city?: unknown }).city;
    return typeof city === 'string' ? city.trim() : '';
  };
  let fallback: string | undefined;
  for (const box of boxes) {
    if (box.type !== 'holidays' || cityOf(box) !== '') continue;
    const legacy = box.config as { countryCode?: unknown; data?: HolidaysConfig['data'] };
    const fromCode = legacyHolidaysLocation(legacy.countryCode);
    if (fromCode) {
      box.config = { city: fromCode, ...(legacy.data ? { data: legacy.data } : {}) };
      continue;
    }
    fallback ??=
      boxes
        .filter((b) => LOCATION_TYPES.has(b.type))
        .map(cityOf)
        .find((c) => c !== '') ?? getKnownLocation();
    box.config = { city: fallback } satisfies HolidaysConfig;
  }
}

function loadFromLocalStorage(): boolean {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return false;
    const parsed: unknown = JSON.parse(saved);
    if (typeof parsed !== 'object' || parsed === null || !('version' in parsed)) {
      return false;
    }
    const obj = parsed as Record<string, unknown>;

    // Version 2: single boxes array
    if (obj.version === 2 && Array.isArray(obj.boxes)) {
      state.boxes = hydrateBoxes(
        obj.boxes as Array<{ type: string; label: string; config: Record<string, string> }>,
      );
      if (typeof obj.showHeaders === 'boolean') state.showHeaders = obj.showHeaders;
      if (typeof obj.fontSize === 'number') state.fontSize = obj.fontSize;
      if (typeof obj.fontWeight === 'number') state.fontWeight = clampFontWeight(obj.fontWeight);
      if (typeof obj.cornerRadius === 'number')
        state.cornerRadius = clampCornerRadius(obj.cornerRadius);
      if (typeof obj.padding === 'number') state.padding = obj.padding;
      if (typeof obj.refreshesPerDay === 'number')
        state.refreshesPerDay = clampRefreshesPerDay(obj.refreshesPerDay);
      // profileId is deliberately NOT restored (#283): every page load starts
      // the simulator on DEFAULT_PROFILE_ID, the only hardware in use. A
      // profile picked for previewing lasts only for the session.
      if (obj.tempUnit === 'F' || obj.tempUnit === 'C') state.tempUnit = obj.tempUnit;
      if (typeof obj.locationIsFallback === 'boolean') {
        state.locationIsFallback = obj.locationIsFallback;
      }
      // `hiddenChips` from before #233 is intentionally ignored: the palette
      // no longer hides chips, and an unknown key must not fail the load.
      return true;
    }

    // Version 1 migration: merge D + P boxes into single array
    if (
      obj.version === 1 &&
      'D' in obj &&
      'P' in obj &&
      Array.isArray((obj as { D: unknown }).D) &&
      Array.isArray((obj as { P: unknown }).P)
    ) {
      const v1 = obj as {
        D: Array<{ type: string; label: string; config: Record<string, string> }>;
        P: Array<{ type: string; label: string; config: Record<string, string> }>;
      };
      state.boxes = hydrateBoxes([...v1.D, ...v1.P]);
      return true;
    }

    return false;
  } catch {
    return false;
  }
}

// Attempt to restore state from localStorage on module load
loadFromLocalStorage();

// -- Config loading (shared by file import + device pairing) ----------------

/**
 * Apply a parsed config object (the export/import schema, version 1 or 2) to
 * state, triggering a full re-render. Returns true if a recognized version was
 * applied, false otherwise. Used by both file import and the device-pairing
 * flow (issue #74), which seeds state from the server response rather than a
 * file or localStorage.
 */
export function loadConfig(parsed: unknown): boolean {
  if (typeof parsed !== 'object' || parsed === null) return false;
  const obj = parsed as Record<string, unknown>;

  // A drop-in device BentoConfig (what exportJSON emits, and what the device's
  // config_json stores): no `version` field but a boxes array. Validate it, then
  // convert to the version-2 editor shape the rest of this function hydrates.
  if (!('version' in obj) && Array.isArray(obj.boxes)) {
    // Strip stale box types BEFORE validating: the Zod union only admits types
    // this build still ships, so one leftover box would otherwise fail the
    // whole config and hide every remaining box from its owner.
    const boxes = dropUnknownBoxTypes(obj.boxes as Array<{ type: string }>);
    const cleaned = boxes.length === obj.boxes.length ? obj : { ...obj, boxes };
    if (!validateBentoConfig(cleaned).valid) return false;
    return loadConfig(fromBentoConfig(cleaned as unknown as BentoConfig));
  }

  if (!('version' in obj)) return false;

  // Version 2: single boxes array
  if (obj.version === 2 && Array.isArray(obj.boxes)) {
    const raw = obj.boxes as Array<{
      type: string;
      label: string;
      config: Record<string, string>;
      split?: string;
      splitRatio?: number;
    }>;
    const hydrated = hydrateBoxes(raw);
    // Every box was stale or malformed. Report failure instead of committing an
    // empty layout: importJSON only alerts when loadConfig returns false, so
    // writing [] here would wipe the user's boxes and look like a clean import.
    if (raw.length > 0 && hydrated.length === 0) return false;
    setState((s) => {
      s.boxes = hydrated;
      if (typeof obj.showHeaders === 'boolean') s.showHeaders = obj.showHeaders;
      if (typeof obj.fontSize === 'number') s.fontSize = obj.fontSize;
      if (typeof obj.fontWeight === 'number') s.fontWeight = clampFontWeight(obj.fontWeight);
      if (typeof obj.cornerRadius === 'number')
        s.cornerRadius = clampCornerRadius(obj.cornerRadius);
      if (typeof obj.padding === 'number') s.padding = obj.padding;
      if (typeof obj.refreshesPerDay === 'number')
        s.refreshesPerDay = clampRefreshesPerDay(obj.refreshesPerDay);
    });
    return true;
  }

  // Version 1 migration: merge D + P into single array
  if (obj.version === 1) {
    const v1 = obj as {
      D:
        | { boxes: Array<{ type: string; label: string; config: Record<string, string> }> }
        | Array<{ type: string; label: string; config: Record<string, string> }>;
      P:
        | { boxes: Array<{ type: string; label: string; config: Record<string, string> }> }
        | Array<{ type: string; label: string; config: Record<string, string> }>;
    };
    const dBoxes = Array.isArray(v1.D) ? v1.D : v1.D?.boxes;
    const pBoxes = Array.isArray(v1.P) ? v1.P : v1.P?.boxes;
    if (!Array.isArray(dBoxes) || !Array.isArray(pBoxes)) return false;
    const raw = [...dBoxes, ...pBoxes];
    const hydrated = hydrateBoxes(raw);
    // Same silent-wipe guard as the version-2 branch above.
    if (raw.length > 0 && hydrated.length === 0) return false;
    setState((s) => {
      s.boxes = hydrated;
    });
    return true;
  }

  return false;
}

// -- Import -----------------------------------------------------------------

export function importJSON(): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json';
  input.style.display = 'none';

  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed: unknown = JSON.parse(reader.result as string);
        if (!loadConfig(parsed)) {
          alert('Invalid InfoBento config file: missing or unsupported version.');
        }
      } catch {
        alert('Failed to parse JSON file. Please check the file format.');
      }
    };
    reader.readAsText(file);
  });

  document.body.appendChild(input);
  input.click();
  document.body.removeChild(input);
}

// -- Export -----------------------------------------------------------------

export function exportJSON(): void {
  // Emit a renderer BentoConfig (width/height from the device target, not the
  // preview profile) so the file drops straight into a device's config_json. importJSON
  // round-trips it back via loadConfig → fromBentoConfig.
  const data = toBentoConfig(state.boxes);
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'infobento-config.json';
  a.click();
  URL.revokeObjectURL(url);
}
