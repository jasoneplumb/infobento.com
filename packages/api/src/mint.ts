/**
 * Intent: Device-minting helpers — create a new device row with a unique,
 *   human-printable pair code, optionally seeding a starter config.
 * Context: Firmware bring-up (#106 Phase 0) and manufacturing provisioning.
 *   `createDevice` (db.ts) is the low-level insert; `claimDevice` binds an
 *   *existing* device to an account. Nothing else *creates* a device — this
 *   does, with pair-code generation + collision retry layered on top.
 */

import { randomInt } from 'node:crypto';
import { createDevice, setConfig, getDevice, type DB, type Device } from './db.js';

/**
 * Unambiguous pair-code alphabet: omits 0/O/1/I/L so a code printed on a
 * sticker can't be mis-keyed. 31 symbols, 6 chars → ~29.7 bits of entropy.
 */
const PAIR_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const PAIR_CODE_LENGTH = 6;
const PAIR_CODE_SYMBOLS: ReadonlySet<string> = new Set(PAIR_CODE_ALPHABET);

/** SQLite error code raised when the `pair_code` UNIQUE constraint is hit. */
const UNIQUE_VIOLATION = 'SQLITE_CONSTRAINT_UNIQUE';

/** Generate a random 6-char pair code from the unambiguous alphabet. */
export function generatePairCode(): string {
  let code = '';
  for (let i = 0; i < PAIR_CODE_LENGTH; i++) {
    // charAt (not []) so noUncheckedIndexedAccess keeps the type `string`.
    code += PAIR_CODE_ALPHABET.charAt(randomInt(PAIR_CODE_ALPHABET.length));
  }
  return code;
}

/**
 * True when `value` has the shape of a pair code — the sticker's six characters,
 * which a user can mistake for the Device ID (#281). This is a shape test only;
 * it never consults the database, so callers can act on it without revealing
 * whether such a pair code exists.
 */
export function isPairCodeShaped(value: string): boolean {
  // Case-insensitive: a person retyping the sticker on a phone keyboard may not
  // hold Shift. Real device ids are 36-char UUIDs, so no valid id can match. A
  // membership test rather than a regex built from the alphabet, so no future
  // alphabet character can change the meaning of a character class.
  if (value.length !== PAIR_CODE_LENGTH) return false;
  const upper = value.toUpperCase();
  // Uppercasing can change the length ('ß' becomes 'SS'), so re-check it.
  if (upper.length !== PAIR_CODE_LENGTH) return false;
  for (let i = 0; i < upper.length; i++) {
    if (!PAIR_CODE_SYMBOLS.has(upper.charAt(i))) return false;
  }
  return true;
}

export interface MintDeviceOptions {
  /** Seed this config JSON so `/api/device/:id/frame` renders instead of 404ing. */
  readonly configJson?: string;
  /** Max attempts to find a non-colliding pair code (default 10). */
  readonly maxRetries?: number;
  /** Pair-code generator override (tests / custom alphabets). */
  readonly genCode?: () => string;
}

/**
 * Create a new unclaimed device with a unique pair code, returning the stored
 * record. Retries on the (astronomically unlikely) pair-code collision; if a
 * config is supplied it is seeded and the re-read record is returned.
 */
export function mintDevice(db: DB, options: MintDeviceOptions = {}): Device {
  const { configJson, maxRetries = 10, genCode = generatePairCode } = options;

  // createDevice + setConfig must be atomic: a crash between them would leave
  // an unclaimed, config-less device whose id is lost and whose firmware 404s.
  const mintOnce = db.transaction((): Device => {
    const device = createDevice(db, { pairCode: genCode() });
    if (configJson === undefined) return device;
    setConfig(db, device.id, configJson);
    // Re-read so the returned record reflects the seeded config + bumped mtime.
    const seeded = getDevice(db, device.id);
    if (!seeded) throw new Error(`mintDevice: device ${device.id} vanished after setConfig`);
    return seeded;
  });

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return mintOnce();
    } catch (err) {
      if (err instanceof Error && (err as { code?: string }).code === UNIQUE_VIOLATION) {
        continue; // pair-code collision — try a fresh code
      }
      throw err;
    }
  }

  throw new Error(`mintDevice: no free pair code after ${maxRetries} attempts`);
}
