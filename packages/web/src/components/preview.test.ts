/**
 * Intent: the Landscape toggle is a *view* preference (issue #159), not part of
 * BentoConfig, and each Display remembers its own (#339). Verify it defaults to
 * landscape, is seeded by the single preference of earlier versions, and
 * round-trips through its own localStorage key across a simulated reload — the
 * persistence contract main.ts relies on to seed the toggle checkbox. The
 * DOM-mounting paths (mountActivePreview etc.) are out of scope here; they're
 * verified by manual UI testing, as noted in state.test.ts.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// The web tests run in a bare Node environment (no DOM). Provide the same
// minimal in-memory localStorage shim used by state.test.ts so the persistence
// paths run for real rather than silently no-op'ing.
if (typeof globalThis.localStorage === 'undefined') {
  const store = new Map<string, string>();
  globalThis.localStorage = {
    getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() {
      return store.size;
    },
  } as Storage;
}

const DISPLAY_KEY = 'infobento-display-settings';
const LEGACY_KEY = 'infobento-landscape';
const E1001 = 'seeed-reterminal-e1001';
const E1003 = 'seeed-reterminal-e1003';

// Re-import fresh so the modules' load-time restore re-runs against the current
// localStorage — this simulates a page reload.
async function freshPreview() {
  vi.resetModules();
  const state = await import('../state.js');
  const preview = await import('./preview.js');
  return { ...preview, setDeviceProfile: state.setDeviceProfile };
}

beforeEach(() => {
  localStorage.clear();
});

describe('landscape orientation preference (issue #159)', () => {
  it('defaults to landscape on first load (nothing persisted)', async () => {
    const { getPreviewOrientation } = await freshPreview();
    expect(getPreviewOrientation()).toBe(true);
  });

  it('persists a switch to portrait across a reload', async () => {
    const first = await freshPreview();
    first.setPreviewOrientation(false); // user unchecks Landscape
    expect(JSON.parse(localStorage.getItem(DISPLAY_KEY) ?? '{}')).toMatchObject({
      [E1001]: { landscape: false },
    });

    // Simulate a reload: the restored preference is portrait, not the default.
    const { getPreviewOrientation } = await freshPreview();
    expect(getPreviewOrientation()).toBe(false);
  });

  it('persists an explicit landscape choice across a reload', async () => {
    localStorage.setItem(LEGACY_KEY, 'false');
    const first = await freshPreview();
    first.setPreviewOrientation(true);

    const { getPreviewOrientation } = await freshPreview();
    expect(getPreviewOrientation()).toBe(true);
  });
});

describe('landscape per Display (#339)', () => {
  it('remembers a separate choice for each Display across a reload', async () => {
    const first = await freshPreview();
    first.setPreviewOrientation(false);
    first.setDeviceProfile(E1003);
    expect(first.getPreviewOrientation()).toBe(true);
    first.setPreviewOrientation(false);
    first.setDeviceProfile(E1001);
    first.setPreviewOrientation(true);

    const next = await freshPreview();
    expect(next.getPreviewOrientation()).toBe(true);
    next.setDeviceProfile(E1003);
    expect(next.getPreviewOrientation()).toBe(false);
  });

  it('starts every Display from the single preference of earlier versions', async () => {
    localStorage.setItem(LEGACY_KEY, 'false');
    const { getPreviewOrientation, setDeviceProfile } = await freshPreview();
    expect(getPreviewOrientation()).toBe(false);
    setDeviceProfile(E1003);
    expect(getPreviewOrientation()).toBe(false);
  });
});
