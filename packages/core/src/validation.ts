/**
 * Intent: Zod-based validation schemas for all bento box configs and full BentoConfig
 * Context: Used by API endpoints for structured field-level error responses
 * Pattern: Schemas mirror the TypeScript types in types.ts — single source of validation truth
 */

import { z } from 'zod';
import { MAX_REFRESHES_PER_DAY } from './types.js';

/**
 * True when `s` is a real calendar date in ISO `YYYY-MM-DD` form.
 *
 * A shape-only regex is not sufficient: `2026-13-99` matches it but parses to
 * `Invalid Date`, and `2026-02-30` silently rolls over to March 2. Stored
 * either way, the first renders a permanent "Today" hero and the second counts
 * down to the wrong day. Round-tripping the parsed components rejects both.
 *
 * Shared with @infobento/data so the fetch boundary and the schema cannot drift.
 */
export function isIsoDateString(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [, yy, mm, dd] = m;
  if (yy === undefined || mm === undefined || dd === undefined) return false;
  const year = Number(yy);
  const month = Number(mm);
  const day = Number(dd);
  // Not `new Date(year, …)`: the legacy two-digit rule maps a year of 0-99 to
  // 1900 + year, so "0050-01-01" would round-trip to 1950 and be rejected.
  // setFullYear has no such rule and still surfaces rollovers (Feb 30 -> Mar 2).
  const parsed = new Date(0);
  parsed.setFullYear(year, month - 1, day);
  return (
    parsed.getFullYear() === year && parsed.getMonth() === month - 1 && parsed.getDate() === day
  );
}

// --- Box config schemas ---

const TextBoxConfigSchema = z.object({
  type: z.literal('text'),
  text: z.string().min(1, 'Text is required'),
  align: z.enum(['left', 'center']).optional(),
});

const WeatherDataSchema = z.object({
  temperature: z.number(),
  condition: z.string(),
  high: z.number(),
  low: z.number(),
});

const WeatherBoxConfigSchema = z.object({
  type: z.literal('weather'),
  city: z.string().min(1, 'City is required'),
  lat: z.number().optional(),
  lon: z.number().optional(),
  data: WeatherDataSchema.optional(),
});

const ForecastEntrySchema = z.object({
  time: z.string(),
  temperature: z.number(),
  condition: z.string(),
});

const ForecastBoxConfigSchema = z.object({
  type: z.literal('forecast'),
  city: z.string().min(1, 'Location is required'),
  lat: z.number().optional(),
  lon: z.number().optional(),
  hours: z.number().int().min(1).max(24).optional(),
  entries: z.array(ForecastEntrySchema).optional(),
});

const Forecast3DEntrySchema = z.object({
  day: z.string(),
  high: z.number(),
  low: z.number(),
  condition: z.string(),
});

const Forecast3DBoxConfigSchema = z.object({
  type: z.literal('forecast3d'),
  city: z.string().min(1, 'Location is required'),
  lat: z.number().optional(),
  lon: z.number().optional(),
  days: z.number().int().min(1).max(20).optional(),
  entries: z.array(Forecast3DEntrySchema).optional(),
});

const CountdownBoxConfigSchema = z.object({
  type: z.literal('countdown'),
  targetDate: z.string().min(1, 'Target date is required'),
  label: z.string().min(1, 'Label is required'),
});

const QRBoxConfigSchema = z.object({
  type: z.literal('qr'),
  url: z.string().min(1, 'URL is required'),
});

const QuoteBoxConfigSchema = z.object({
  type: z.literal('quote'),
  text: z.string().min(1, 'Text is required'),
  author: z.string().optional(),
  tags: z.string().optional(),
});

const DateDataSchema = z.object({
  utcOffsetSeconds: z.number(),
});

const DateBoxConfigSchema = z.object({
  type: z.literal('date'),
  city: z.string().optional(),
  data: DateDataSchema.optional(),
  showYearProgress: z.boolean().optional(),
});

const MoonBoxConfigSchema = z.object({
  type: z.literal('moon'),
});

const SunDataSchema = z.object({
  sunrise: z.string(),
  sunset: z.string(),
  dayLength: z.string(),
});

const SunBoxConfigSchema = z.object({
  type: z.literal('sun'),
  city: z.string().min(1, 'City is required'),
  lat: z.number().optional(),
  lon: z.number().optional(),
  data: SunDataSchema.optional(),
});

const AQIDataSchema = z.object({
  aqi: z.number(),
  category: z.string(),
  dominantPollutant: z.string(),
  uvIndex: z.number().optional(),
});

const AQIBoxConfigSchema = z.object({
  type: z.literal('aqi'),
  city: z.string().min(1, 'City is required'),
  lat: z.number().optional(),
  lon: z.number().optional(),
  data: AQIDataSchema.optional(),
});

const UVDataSchema = z.object({
  uvIndex: z.number(),
  category: z.string(),
});

const UVBoxConfigSchema = z.object({
  type: z.literal('uv'),
  city: z.string().min(1, 'City is required'),
  lat: z.number().optional(),
  lon: z.number().optional(),
  data: UVDataSchema.optional(),
});

const PollenDataSchema = z.object({
  allergen: z.string(),
  count: z.number(),
  level: z.string(),
});

const PollenBoxConfigSchema = z.object({
  type: z.literal('pollen'),
  city: z.string().min(1, 'City is required'),
  lat: z.number().optional(),
  lon: z.number().optional(),
  data: PollenDataSchema.optional(),
});

const ProgressBoxConfigSchema = z.object({
  type: z.literal('progress'),
  label: z.string().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
});

const StockDataSchema = z.object({
  price: z.number(),
  change: z.number(),
  changePercent: z.number(),
});

const StockDurationSchema = z.enum(['1d', '5d', '1mo', '3mo', '6mo', '1y', '5y']);

const StocksBoxConfigSchema = z.object({
  type: z.literal('stocks'),
  symbol: z.string().min(1, 'Symbol is required'),
  duration: StockDurationSchema.optional(),
  data: StockDataSchema.optional(),
});

const HoroscopeBoxConfigSchema = z.object({
  type: z.literal('horoscope'),
  sign: z.string().min(1, 'Sign is required'),
  text: z.string().min(1, 'Text is required'),
  date: z.string().optional(),
});

const OnThisDayBoxConfigSchema = z.object({
  type: z.literal('onthisday'),
  text: z.string().min(1, 'Text is required'),
  year: z.string().optional(),
  category: z.string().optional(),
});

const HolidayDataSchema = z.object({
  name: z.string(),
  // Real calendar date, not just the ISO shape: an unconstrained string lets a
  // crafted payload store "not-a-date" (NaN countdown), and the shape alone
  // still admits "2026-13-99" (Invalid Date -> a permanent "Today" hero).
  date: z.string().refine(isIsoDateString, 'Must be a real ISO date (YYYY-MM-DD)'),
});

const HolidaysBoxConfigSchema = z
  .object({
    type: z.literal('holidays'),
    // The location whose country's holidays are shown (#358).
    city: z.string().optional(),
    // Legacy, optional since #358. Exactly two ASCII letters: the code is
    // interpolated into the Nager.Date request path, so anything permitting
    // '/', '.' or '?' allows traversal to an unintended upstream endpoint. Case-insensitive because every consumer
    // (data fetcher, API hydrate) already uppercases before use — rejecting
    // "gb" would buy no safety while breaking direct API callers.
    countryCode: z
      .string()
      .regex(/^[A-Za-z]{2}$/, 'Must be a 2-letter ISO 3166-1 alpha-2 country code')
      .optional(),
    data: HolidayDataSchema.optional(),
  })
  .refine((c) => (c.city ?? '').trim() !== '' || c.countryCode !== undefined, {
    message: 'Location is required',
    path: ['city'],
  });

// --- BentoBox schema ---

const BentoBoxBaseSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  split: z.enum(['left', 'right']).optional(),
  weight: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  // Left-box width percent (divider position); layout clamps to 20–80. Range
  // is lenient (0–100) so legacy enum values (1/2/3) still validate.
  splitRatio: z.number().min(0).max(100).optional(),
});

const TextBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('text'),
  config: TextBoxConfigSchema.optional(),
});

const WeatherBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('weather'),
  config: WeatherBoxConfigSchema.optional(),
});

const ForecastBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('forecast'),
  config: ForecastBoxConfigSchema.optional(),
});

const Forecast3DBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('forecast3d'),
  config: Forecast3DBoxConfigSchema.optional(),
});

const CountdownBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('countdown'),
  config: CountdownBoxConfigSchema.optional(),
});

const QRBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('qr'),
  config: QRBoxConfigSchema.optional(),
});

const QuoteBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('quote'),
  config: QuoteBoxConfigSchema.optional(),
});

const DateBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('date'),
  config: DateBoxConfigSchema.optional(),
});

const MoonBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('moon'),
  config: MoonBoxConfigSchema.optional(),
});

const SunBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('sun'),
  config: SunBoxConfigSchema.optional(),
});

const AQIBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('aqi'),
  config: AQIBoxConfigSchema.optional(),
});

const UVBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('uv'),
  config: UVBoxConfigSchema.optional(),
});

const PollenBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('pollen'),
  config: PollenBoxConfigSchema.optional(),
});

const ProgressBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('progress'),
  config: ProgressBoxConfigSchema.optional(),
});

const StocksBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('stocks'),
  config: StocksBoxConfigSchema.optional(),
});

const HoroscopeBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('horoscope'),
  config: HoroscopeBoxConfigSchema.optional(),
});

const OnThisDayBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('onthisday'),
  config: OnThisDayBoxConfigSchema.optional(),
});

const HolidaysBentoBoxSchema = BentoBoxBaseSchema.extend({
  type: z.literal('holidays'),
  config: HolidaysBoxConfigSchema.optional(),
});

const BentoBoxSchema = z.discriminatedUnion('type', [
  TextBentoBoxSchema,
  WeatherBentoBoxSchema,
  ForecastBentoBoxSchema,
  Forecast3DBentoBoxSchema,
  CountdownBentoBoxSchema,
  QRBentoBoxSchema,
  QuoteBentoBoxSchema,
  DateBentoBoxSchema,
  MoonBentoBoxSchema,
  SunBentoBoxSchema,
  AQIBentoBoxSchema,
  UVBentoBoxSchema,
  PollenBentoBoxSchema,
  ProgressBentoBoxSchema,
  StocksBentoBoxSchema,
  HoroscopeBentoBoxSchema,
  OnThisDayBentoBoxSchema,
  HolidaysBentoBoxSchema,
]);

// --- Full config schema ---

export const BentoConfigSchema = z.object({
  boxes: z
    .array(BentoBoxSchema)
    .min(1, 'Config must have at least one bento box')
    .max(10, 'Config cannot exceed 10 bento boxes'),
  refreshesPerDay: z.number().int().min(0).max(MAX_REFRESHES_PER_DAY),
  showHeaders: z.boolean().optional(),
  fontSize: z.number().int().min(8).max(42).optional(),
  fontWeight: z.number().min(0.1).max(0.9).multipleOf(0.1).optional(),
  cornerRadius: z.number().int().min(0).max(7).optional(),
  padding: z.number().int().min(0).max(10).optional(),
  width: z.number().int().positive().max(4096).optional(),
  height: z.number().int().positive().max(4096).optional(),
});

// --- Validation function ---

export interface ValidationError {
  readonly path: string;
  readonly message: string;
}

export interface ValidationResult {
  readonly valid: boolean;
  readonly errors: ValidationError[];
}

/**
 * intent: Validate a raw input against the BentoConfig schema
 * method: Uses Zod for structured parsing with field-level error paths
 * effect: Returns { valid, errors } with human-readable paths like "boxes[0].config.url"
 */
export function validateBentoConfig(input: unknown): ValidationResult {
  const result = BentoConfigSchema.safeParse(input);

  if (result.success) {
    return { valid: true, errors: [] };
  }

  const errors: ValidationError[] = result.error.issues.map((issue) => ({
    path: issue.path
      .map((p) => (typeof p === 'number' ? `[${String(p)}]` : String(p)))
      .join('.')
      .replace(/\.\[/g, '['),
    message: issue.message,
  }));

  return { valid: false, errors };
}
