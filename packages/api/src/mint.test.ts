import { describe, it, expect, beforeEach } from 'vitest';
import { createDb, getDevice, type DB } from './db.js';
import { generatePairCode, isPairCodeShaped, mintDevice } from './mint.js';

let db: DB;

beforeEach(() => {
  db = createDb(':memory:');
});

describe('generatePairCode', () => {
  it('returns a 6-char code from the unambiguous alphabet', () => {
    for (let i = 0; i < 500; i++) {
      const code = generatePairCode();
      expect(code).toHaveLength(6);
      // No 0/O/1/I/L — only the unambiguous symbols.
      expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
    }
  });
});

describe('isPairCodeShaped', () => {
  it('accepts every code generatePairCode produces', () => {
    for (let i = 0; i < 200; i++) expect(isPairCodeShaped(generatePairCode())).toBe(true);
  });

  it('accepts a pair code typed in lower case', () => {
    expect(isPairCodeShaped('rj8m3q')).toBe(true);
    // 'ß' is one char but uppercases to 'SS': a 7-char result is not a pair code
    expect(isPairCodeShaped('RJ8ß3Q')).toBe(false);
  });

  it('rejects a real device id (UUID)', () => {
    const device = mintDevice(db);
    expect(isPairCodeShaped(device.id)).toBe(false);
  });

  it.each([
    ['too short', 'RJ8M3'],
    ['too long', 'RJ8M3QA'],
    ['ambiguous symbol 0', 'RJ8M30'],
    ['ambiguous symbol O', 'RJ8M3O'],
    ['ambiguous symbol 1', 'RJ8M31'],
    ['ambiguous symbol I', 'RJ8M3I'],
    ['ambiguous symbol L', 'RJ8M3L'],
    ['surrounding whitespace', ' RJ8M3Q'],
    ['empty', ''],
  ])('rejects %s', (_label, value) => {
    expect(isPairCodeShaped(value)).toBe(false);
  });
});

describe('mintDevice', () => {
  it('creates an unclaimed device with a pair code and persists it', () => {
    const device = mintDevice(db);
    expect(device.id).toBeTruthy();
    expect(device.pair_code).toHaveLength(6);
    expect(device.owner_account_id).toBeNull();
    expect(device.config_json).toBeNull();
    expect(getDevice(db, device.id)?.pair_code).toBe(device.pair_code);
  });

  it('seeds config when configJson is provided', () => {
    // Intentionally invalid per BentoConfigSchema — mintDevice treats
    // configJson as an opaque string and stores it as-is (no validation).
    const configJson = JSON.stringify({ boxes: [] });
    const device = mintDevice(db, { configJson });
    expect(device.config_json).toBe(configJson);
    expect(getDevice(db, device.id)?.config_json).toBe(configJson);
  });

  it('retries on a pair-code collision and still succeeds', () => {
    const taken = mintDevice(db).pair_code;
    const codes = [taken, taken, 'FRESH7'];
    let i = 0;
    const genCode = (): string => codes[i++] ?? 'BACKUP';
    const device = mintDevice(db, { genCode });
    expect(device.pair_code).toBe('FRESH7');
  });

  it('throws after exhausting retries on a persistent collision', () => {
    const taken = mintDevice(db).pair_code;
    expect(() => mintDevice(db, { genCode: () => taken, maxRetries: 3 })).toThrow(
      /no free pair code/,
    );
  });
});
