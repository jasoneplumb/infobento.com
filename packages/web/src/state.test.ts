/**
 * Intent: cover the small state-mutation invariants that aren't obvious from
 *   reading the actions in isolation. The DOM-touching paths (renderPreview
 *   etc.) are out of scope here — those are verified by manual UI testing.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  addBox,
  changeBoxType,
  getBoxes,
  loadConfig,
  serializeBoxes,
  setState,
  updateConfig,
  updateConfigList,
  updateLabel,
  BOX_TYPE_LABELS,
  getPersistenceMode,
  getActiveDeviceId,
  enterCloudMode,
  exitToLocalMode,
  onCloudPersist,
  onPersistenceChange,
  getActiveDevice,
  getRememberedDevice,
  forgetRememberedDevice,
  _resetPersistenceForTesting,
  getDeviceProfile,
  setDeviceProfile,
  getDisplaySettings,
  getFontSize,
  setFontSize,
  setFontWeight,
  setCornerRadius,
  setPadding,
  getShowHeaders,
  setShowHeaders,
  getLandscape,
  setLandscape,
  mergeBoxes,
  setSplitRatio,
  legacyHolidaysLocation,
} from './state.js';
import { DEFAULT_PROFILE_ID, DEVICE_PROFILES } from '@infobento/core';

// The web tests run in a bare Node environment (no DOM). Provide a minimal
// in-memory localStorage so the local-buffer persistence paths are exercised
// for real rather than silently no-op'ing.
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

beforeEach(() => {
  _resetPersistenceForTesting();
  localStorage.clear();
  setState((s) => {
    s.boxes = [];
  });
});

describe('serializeBoxes (export/persist round-trip)', () => {
  it('preserves merged-row markers (split side + divider ratio)', () => {
    addBox('weather');
    addBox('quote');
    setState((s) => {
      s.boxes[0] = { ...s.boxes[0]!, split: 'left', splitRatio: 35 };
      s.boxes[1] = { ...s.boxes[1]!, split: 'right' };
    });
    const out = serializeBoxes(getBoxes());
    expect(out[0]).toMatchObject({ split: 'left', splitRatio: 35 });
    expect(out[1]).toMatchObject({ split: 'right' });
  });

  it('omits the default divider ratio (50) but keeps the split', () => {
    addBox('weather');
    setState((s) => {
      s.boxes[0] = { ...s.boxes[0]!, split: 'left', splitRatio: 50 };
    });
    const out = serializeBoxes(getBoxes());
    expect(out[0]).toHaveProperty('split', 'left');
    expect(out[0]).not.toHaveProperty('splitRatio');
  });
});

describe('changeBoxType', () => {
  it('replaces type and resets config to the new defaults', () => {
    addBox('horoscope');
    const id = getBoxes()[0]!.id;
    changeBoxType(id, 'quote');
    const box = getBoxes()[0]!;
    expect(box.type).toBe('quote');
    expect(box.config).toEqual({ content: '', author: '' });
  });

  it('overwrites the label when it still matches the old default', () => {
    addBox('horoscope');
    const id = getBoxes()[0]!.id;
    expect(getBoxes()[0]!.label).toBe(BOX_TYPE_LABELS.horoscope);
    changeBoxType(id, 'quote');
    expect(getBoxes()[0]!.label).toBe(BOX_TYPE_LABELS.quote);
  });

  it('preserves a user-customized label across a type switch', () => {
    addBox('horoscope');
    const id = getBoxes()[0]!.id;
    updateLabel(id, 'My favorite');
    changeBoxType(id, 'quote');
    expect(getBoxes()[0]!.label).toBe('My favorite');
  });

  it('preserves split and splitRatio (layout invariants)', () => {
    addBox('weather');
    addBox('quote');
    const left = getBoxes()[0]!;
    const right = getBoxes()[1]!;
    setState((s) => {
      // Hand-set up a split pair with a non-default ratio.
      s.boxes[0] = { ...left, split: 'left', splitRatio: 33 };
      s.boxes[1] = { ...right, split: 'right' };
    });
    const leftId = getBoxes()[0]!.id;
    changeBoxType(leftId, 'date');
    const after = getBoxes()[0]!;
    expect(after.type).toBe('date');
    expect(after.split).toBe('left');
    expect(after.splitRatio).toBe(33);
    // Right partner is untouched.
    expect(getBoxes()[1]!.split).toBe('right');
  });

  it('is a no-op when the new type matches the current type', () => {
    addBox('quote');
    const id = getBoxes()[0]!.id;
    setState((s) => {
      const box = s.boxes[0];
      if (box) {
        (box.config as { content: string; author: string }).content = 'edited';
      }
    });
    changeBoxType(id, 'quote');
    const cfg = getBoxes()[0]!.config as { content: string };
    expect(cfg.content).toBe('edited');
  });
});

describe('loadConfig (device pairing / import shared loader)', () => {
  it('applies a version-2 config into state', () => {
    const ok = loadConfig({
      version: 2,
      boxes: [{ type: 'text', label: 'Hi', config: { content: 'yo' } }],
    });
    expect(ok).toBe(true);
    const boxes = getBoxes();
    expect(boxes).toHaveLength(1);
    expect(boxes[0]!.type).toBe('text');
    expect((boxes[0]!.config as { content: string }).content).toBe('yo');
  });

  it('applies a drop-in BentoConfig (no version field) via fromBentoConfig', () => {
    // This is the shape exportJSON now emits and the device's config_json stores:
    // versionless, boxes carry id + config.type, dimensions present.
    const ok = loadConfig({
      boxes: [{ id: '1', type: 'text', label: 'Hi', config: { type: 'text', text: 'drop-in' } }],
      refreshesPerDay: 1,
      width: 800,
      height: 480,
    });
    expect(ok).toBe(true);
    const boxes = getBoxes();
    expect(boxes).toHaveLength(1);
    expect(boxes[0]!.type).toBe('text');
    expect((boxes[0]!.config as { content: string }).content).toBe('drop-in');
  });

  it('rejects an object with no recognizable version', () => {
    addBox('quote');
    const before = getBoxes().length;
    expect(loadConfig({ foo: 'bar' })).toBe(false);
    expect(loadConfig(null)).toBe(false);
    expect(loadConfig({ version: 99 })).toBe(false);
    // A versionless object with a boxes array but invalid contents is rejected.
    expect(loadConfig({ boxes: [{ type: 'nope' }] })).toBe(false);
    // State is left untouched when nothing was applied.
    expect(getBoxes()).toHaveLength(before);
  });
});

describe('persistence mode (local vs cloud, issue #76)', () => {
  it('defaults to local mode with no active device', () => {
    expect(getPersistenceMode()).toBe('local');
    expect(getActiveDeviceId()).toBeNull();
  });

  it('routes saves to the cloud hook in cloud mode and leaves localStorage untouched', () => {
    // Establish a local buffer first.
    addBox('weather');
    const localBuffer = localStorage.getItem('infobento-config');
    expect(localBuffer).not.toBeNull();

    const cloudSave = vi.fn();
    onCloudPersist(cloudSave);
    enterCloudMode('device-1');
    expect(getPersistenceMode()).toBe('cloud');
    expect(getActiveDeviceId()).toBe('device-1');

    // An edit in cloud mode must hit the cloud hook, NOT localStorage.
    addBox('quote');
    expect(cloudSave).toHaveBeenCalled();
    expect(localStorage.getItem('infobento-config')).toBe(localBuffer);
  });

  it('seeds the editor from a cloud config without echoing a save back', () => {
    addBox('weather'); // local buffer
    const cloudSave = vi.fn();
    onCloudPersist(cloudSave);

    enterCloudMode('device-1', {
      seed: {
        version: 2,
        boxes: [
          { type: 'text', label: 'A', config: { content: 'one' } },
          { type: 'text', label: 'B', config: { content: 'two' } },
        ],
      },
    });

    // The seed was applied to the editor...
    expect(getBoxes()).toHaveLength(2);
    expect(getBoxes()[0]!.type).toBe('text');
    // ...but applying it must not trigger a save-back.
    expect(cloudSave).not.toHaveBeenCalled();
  });

  it('sign-out restores the local edits buffer without loss', () => {
    // Local buffer: a single weather box.
    addBox('weather');
    expect(getBoxes()).toHaveLength(1);

    // Switch to a device whose config differs.
    enterCloudMode('device-1', {
      seed: {
        version: 2,
        boxes: [
          { type: 'quote', label: 'Q', config: { content: 'hi', author: '' } },
          { type: 'onthisday', label: 'O', config: { content: 'ha', category: 'events' } },
        ],
      },
    });
    expect(getBoxes()).toHaveLength(2);

    // Signing out reverts to local mode and the preserved local buffer.
    exitToLocalMode();
    expect(getPersistenceMode()).toBe('local');
    expect(getActiveDeviceId()).toBeNull();
    expect(getBoxes()).toHaveLength(1);
    expect(getBoxes()[0]!.type).toBe('weather');
  });
});

describe('remembered device survives a reload (#284)', () => {
  it('remembers the selected device and its label', () => {
    enterCloudMode('device-1', { label: 'ABC123' });
    expect(getActiveDevice()).toEqual({ id: 'device-1', label: 'ABC123' });
    expect(getRememberedDevice()).toEqual({ id: 'device-1', label: 'ABC123' });
  });

  it('has the same shape with no label before and after a reload', () => {
    enterCloudMode('device-1');
    expect(getActiveDevice()).toStrictEqual({ id: 'device-1' });
    expect(getRememberedDevice()).toStrictEqual({ id: 'device-1' });
  });

  it('forgets it on the way back to local mode (sign-out, unpair, lost access)', () => {
    enterCloudMode('device-1', { label: 'ABC123' });
    exitToLocalMode();
    expect(getRememberedDevice()).toBeNull();
  });

  it('stores only the selection, never the device config', () => {
    enterCloudMode('device-1', {
      label: 'ABC123',
      seed: { version: 2, boxes: [{ type: 'text', label: 'A', config: { content: 'x' } }] },
    });
    expect(JSON.parse(localStorage.getItem('infobento-active-device') ?? 'null')).toEqual({
      id: 'device-1',
      label: 'ABC123',
    });
  });

  it('treats a missing, corrupt, or malformed record as nothing remembered', () => {
    expect(getRememberedDevice()).toBeNull();
    for (const raw of ['{ truncated', '"device-1"', '{"id":""}', '{"id":42}', 'null']) {
      localStorage.setItem('infobento-active-device', raw);
      expect(getRememberedDevice(), raw).toBeNull();
    }
    localStorage.setItem('infobento-active-device', '{"id":"device-1","label":7}');
    expect(getRememberedDevice()).toEqual({ id: 'device-1' });
    forgetRememberedDevice();
    expect(localStorage.getItem('infobento-active-device')).toBeNull();
  });

  it('notifies the UI on every mode change so the save target stays accurate', () => {
    const changed = vi.fn();
    onPersistenceChange(changed);
    enterCloudMode('device-1');
    expect(changed).toHaveBeenCalledTimes(1);
    exitToLocalMode();
    expect(changed).toHaveBeenCalledTimes(2);
  });
});

describe('loadConfig — configs naming a removed box type', () => {
  beforeEach(() => {
    setState((s) => {
      s.boxes = [];
    });
  });

  it('loads the surviving boxes from a device config that still names a removed type', () => {
    // A device paired before #210 has `joke` sitting in its stored config_json.
    // Zod no longer admits that type, so without the pre-filter the whole
    // config is rejected and the owner sees none of their boxes.
    const ok = loadConfig({
      boxes: [
        { id: 'a', type: 'quote', label: 'Q', config: { type: 'quote', text: 'hi' } },
        { id: 'b', type: 'joke', label: 'J', config: { type: 'joke', text: 'ha' } },
        { id: 'c', type: 'weather', label: 'W', config: { type: 'weather', city: 'Reno' } },
      ],
      refreshesPerDay: 2,
    });

    expect(ok).toBe(true);
    expect(getBoxes().map((b) => b.type)).toEqual(['quote', 'weather']);
  });

  it('drops a removed type from a version-2 editor config', () => {
    // formBuilders has no entry for 'habit' any more, so leaving it in would
    // make buildConfigForm throw rather than degrade.
    const ok = loadConfig({
      version: 2,
      boxes: [
        { type: 'habit', label: 'H', config: { habits: [] } },
        { type: 'date', label: 'D', config: {} },
      ],
    });

    expect(ok).toBe(true);
    expect(getBoxes().map((b) => b.type)).toEqual(['date']);
  });

  it('reports failure when every box names a removed type', () => {
    // Nothing loadable is left; the caller keeps whatever it had.
    expect(
      loadConfig({
        boxes: [{ id: 'a', type: 'calendar', label: 'C', config: { type: 'calendar' } }],
        refreshesPerDay: 2,
      }),
    ).toBe(false);
  });
});

describe('loadConfig — legacy hiddenChips key (#233)', () => {
  beforeEach(() => {
    setState((s) => {
      s.boxes = [];
    });
  });

  it('loads a stored config that still carries hiddenChips, ignoring the key', () => {
    // Anyone who used the editor before #233 has `hiddenChips` in their stored
    // config. The palette no longer hides chips, so the key is meaningless —
    // but it must not fail the load and cost them their layout.
    const ok = loadConfig({
      version: 2,
      boxes: [
        { type: 'date', label: 'D', config: {} },
        { type: 'quote', label: 'Q', config: { text: 'hi' } },
      ],
      hiddenChips: ['weather', 'moon'],
    });

    expect(ok).toBe(true);
    expect(getBoxes().map((b) => b.type)).toEqual(['date', 'quote']);
  });

  it('does not write hiddenChips back out when persisting', () => {
    // The discriminating check: before #233 the key round-tripped into the
    // stored payload, so a stale hidden set outlived the feature that set it.
    loadConfig({
      version: 2,
      boxes: [{ type: 'date', label: 'D', config: {} }],
      hiddenChips: ['weather'],
    });

    const stored = localStorage.getItem('infobento-config');
    expect(stored).not.toBeNull();
    expect(Object.keys(JSON.parse(stored ?? '{}') as object)).not.toContain('hiddenChips');
  });

  it('tolerates a malformed hiddenChips value', () => {
    // The old loader type-filtered this array; nothing reads it now, so even a
    // non-array must pass straight through rather than throw.
    const ok = loadConfig({
      version: 2,
      boxes: [{ type: 'date', label: 'D', config: {} }],
      hiddenChips: 'not-an-array',
    });

    expect(ok).toBe(true);
    expect(getBoxes().map((b) => b.type)).toEqual(['date']);
  });
});

describe('loadConfig — malformed boxes arrays', () => {
  beforeEach(() => {
    setState((s) => {
      s.boxes = [];
    });
  });

  it('rejects null and primitive elements without throwing', () => {
    // The pre-filter runs upstream of Zod, which used to absorb any element
    // shape. Reading .type off null would throw past loadConfig's try/finally.
    expect(() =>
      loadConfig({
        boxes: [null, 42, 'nope', undefined, { type: 'weather', label: 'W', config: {} }],
        refreshesPerDay: 2,
      }),
    ).not.toThrow();
  });

  it('keeps the valid boxes alongside malformed elements', () => {
    const ok = loadConfig({
      boxes: [
        null,
        { id: 'a', type: 'quote', label: 'Q', config: { type: 'quote', text: 'hi' } },
        { type: 'joke', label: 'J', config: { type: 'joke', text: 'ha' } },
      ],
      refreshesPerDay: 2,
    });
    expect(ok).toBe(true);
    expect(getBoxes().map((b) => b.type)).toEqual(['quote']);
  });

  it('drops a box whose type is not a string', () => {
    expect(() =>
      loadConfig({ version: 2, boxes: [{ type: 7, label: 'x', config: {} }] }),
    ).not.toThrow();
    expect(getBoxes()).toHaveLength(0);
  });
});

describe('loadConfig — never silently wipes a layout', () => {
  beforeEach(() => {
    setState((s) => {
      s.boxes = [];
    });
    addBox('weather');
  });

  it('reports failure and keeps existing boxes when a v2 import is all stale', () => {
    // importJSON only alerts when loadConfig returns false. Returning true here
    // would wipe the user's layout and look like a clean import.
    const ok = loadConfig({
      version: 2,
      boxes: [
        { type: 'joke', label: 'J', config: {} },
        { type: 'habit', label: 'H', config: {} },
      ],
    });
    expect(ok).toBe(false);
    expect(getBoxes().map((b) => b.type)).toEqual(['weather']);
  });

  it('reports failure and keeps existing boxes when a v1 import is all stale', () => {
    const ok = loadConfig({
      version: 1,
      D: [{ type: 'calendar', label: 'C', config: {} }],
      P: [{ type: 'joke', label: 'J', config: {} }],
    });
    expect(ok).toBe(false);
    expect(getBoxes().map((b) => b.type)).toEqual(['weather']);
  });

  it('still accepts a genuinely empty boxes array', () => {
    // Distinct from "everything was stale" — nothing was dropped.
    expect(loadConfig({ version: 2, boxes: [] })).toBe(true);
    expect(getBoxes()).toHaveLength(0);
  });

  it('commits the survivors when a v2 import is only partly stale', () => {
    const ok = loadConfig({
      version: 2,
      boxes: [
        { type: 'joke', label: 'J', config: {} },
        { type: 'date', label: 'D', config: {} },
      ],
    });
    expect(ok).toBe(true);
    expect(getBoxes().map((b) => b.type)).toEqual(['date']);
  });
});

describe('in-row config edits persist (#192)', () => {
  it('writes an updateConfig value to localStorage in local mode', () => {
    addBox('date');
    const id = getBoxes()[0]!.id;

    updateConfig(id, 'showYearProgress', true);

    // The bug: the preview updated but the value never left memory, so the
    // stored config came back as {"type":"date"} with the key simply absent.
    const stored = localStorage.getItem('infobento-config');
    expect(stored).toContain('showYearProgress');
    expect(JSON.parse(stored!)).toMatchObject({
      boxes: [{ config: { showYearProgress: true } }],
    });
  });

  it('pushes an updateConfig value to the cloud hook in cloud mode', () => {
    addBox('date');
    const id = getBoxes()[0]!.id;
    const cloudSave = vi.fn();
    onCloudPersist(cloudSave);
    enterCloudMode('device-1');
    cloudSave.mockClear();

    updateConfig(id, 'showYearProgress', true);

    // Without this the device kept rendering the old config indefinitely —
    // the exact bench symptom in #192.
    expect(cloudSave).toHaveBeenCalled();
  });

  it('persists a box label rename (updateLabel — third instance of #192)', () => {
    addBox('quote');
    const id = getBoxes()[0]!.id;
    const cloudSave = vi.fn();
    onCloudPersist(cloudSave);
    enterCloudMode('device-1');
    cloudSave.mockClear();

    // Renaming a box and changing nothing else previously lost the rename on
    // reload. Found by review on #204 after updateConfig/updateConfigList were
    // fixed — a sweep of every exported mutator confirms this was the last one.
    updateLabel(id, 'My favorite');

    expect(cloudSave).toHaveBeenCalled();
    expect(getBoxes()[0]!.label).toBe('My favorite');
  });

  it('persists updateConfigList edits too', () => {
    addBox('date');
    const id = getBoxes()[0]!.id;
    const cloudSave = vi.fn();
    onCloudPersist(cloudSave);
    enterCloudMode('device-1');
    cloudSave.mockClear();

    updateConfigList(id, 'entries', [{ day: 'Sat', high: 62, low: 43 }]);

    expect(cloudSave).toHaveBeenCalled();
  });

  it('still does not persist while a cloud seed is being applied', () => {
    // enterCloudMode's seed path suppresses persistence to avoid echoing the
    // fetched config straight back at the server; adding persist() to
    // updateConfig must not defeat that.
    const cloudSave = vi.fn();
    onCloudPersist(cloudSave);
    enterCloudMode('device-1', {
      seed: {
        version: 2,
        boxes: [{ type: 'text', label: 'A', config: { content: 'one' } }],
      },
    });
    expect(cloudSave).not.toHaveBeenCalled();
  });
});

describe('display profile always starts on the default (#283)', () => {
  it('ignores a profile saved by an earlier visit, so saves carry the E1001 size', async () => {
    localStorage.setItem(
      'infobento-config',
      JSON.stringify({ version: 2, boxes: [], profileId: 'gdeh0576-920x680' }),
    );
    // A fresh module load is a page load: it restores from localStorage.
    vi.resetModules();
    const freshState = await import('./state.js');
    const { toBentoConfig } = await import('./config-map.js');
    const { DEFAULT_PROFILE_ID } = await import('@infobento/core');

    expect(freshState.getDeviceProfile().id).toBe(DEFAULT_PROFILE_ID);
    expect(toBentoConfig()).toMatchObject({ width: 800, height: 480 });
  });

  it('keeps a previewed profile out of saves to a paired device', async () => {
    vi.resetModules();
    const freshState = await import('./state.js');
    const { toBentoConfig } = await import('./config-map.js');
    const cloudSave = vi.fn();
    freshState.onCloudPersist(cloudSave);
    freshState.enterCloudMode('device-1');

    freshState.setDeviceProfile('gdeh0576-920x680');
    expect(freshState.getDeviceProfile().id).toBe('gdeh0576-920x680');
    // Switching the preview alone schedules no save to the device…
    expect(cloudSave).not.toHaveBeenCalled();

    // …and a save triggered by a real edit still carries the device's size.
    freshState.addBox('quote');
    expect(cloudSave).toHaveBeenCalled();
    expect(toBentoConfig()).toMatchObject({ width: 800, height: 480 });
  });
});

describe('eInk settings per Display (#339)', () => {
  const E1003 = 'seeed-reterminal-e1003';
  const DEVICE_DEFAULTS = {
    fontSize: 38,
    fontWeight: 0.4,
    cornerRadius: 3,
    padding: 4,
    showHeaders: false,
  };

  beforeEach(() => {
    // The device target's settings live in module state; start each case from the defaults.
    setDeviceProfile(DEFAULT_PROFILE_ID);
    setFontSize(38);
    setFontWeight(0.4);
    setCornerRadius(3);
    setPadding(4);
    setShowHeaders(false);
    setLandscape(true);
  });

  it('keeps each Display apart: it follows the device until edited, then holds its own', () => {
    setFontSize(30);
    setDeviceProfile(E1003);
    expect(getFontSize()).toBe(30);
    setFontSize(24);
    setDeviceProfile(DEFAULT_PROFILE_ID);
    expect(getFontSize()).toBe(30);
    setDeviceProfile(E1003);
    expect(getFontSize()).toBe(24);
    // Editing one setting snapshots the rest, so a later device edit no longer moves them.
    setDeviceProfile(DEFAULT_PROFILE_ID);
    setPadding(8);
    expect(getDisplaySettings(E1003)).toMatchObject({ fontSize: 24, padding: 4 });
  });

  it('restores every setting on the next visit, leaving the device unchanged', async () => {
    setDeviceProfile(E1003);
    setFontSize(24);
    setFontWeight(0.7);
    setCornerRadius(0);
    setPadding(2);
    setShowHeaders(true);

    vi.resetModules();
    const fresh = await import('./state.js');
    expect(fresh.getDisplaySettings(E1003)).toEqual({
      fontSize: 24,
      fontWeight: 0.7,
      cornerRadius: 0,
      padding: 2,
      showHeaders: true,
    });
    expect(fresh.getDisplaySettings(DEFAULT_PROFILE_ID)).toEqual(DEVICE_DEFAULTS);
  });

  it('never reaches the device config or a paired device, in cloud mode too', async () => {
    vi.resetModules();
    const fresh = await import('./state.js');
    const { toBentoConfig } = await import('./config-map.js');
    const cloudSave = vi.fn();
    fresh.onCloudPersist(cloudSave);
    fresh.enterCloudMode('device-1');

    fresh.setDeviceProfile(E1003);
    fresh.setFontSize(24);
    expect(cloudSave).not.toHaveBeenCalled();
    expect(localStorage.getItem('infobento-display-settings')).toContain(E1003);
    expect(toBentoConfig()).toMatchObject({ fontSize: 38, width: 800 });
    const e1003 = DEVICE_PROFILES.find((p) => p.id === E1003);
    if (!e1003) throw new Error('E1003 profile missing');
    expect(toBentoConfig(fresh.getBoxes(), e1003)).toMatchObject({ fontSize: 24, width: 1872 });

    // An edit to the device's own display still saves to it.
    fresh.setDeviceProfile(DEFAULT_PROFILE_ID);
    fresh.setFontSize(30);
    expect(cloudSave).toHaveBeenCalled();
    expect(toBentoConfig()).toMatchObject({ fontSize: 30 });
  });

  it('clamps stored values and ignores malformed ones', async () => {
    localStorage.setItem(
      'infobento-display-settings',
      JSON.stringify({
        [E1003]: { settings: { fontSize: 999, fontWeight: 'bold', padding: -5 }, landscape: 'no' },
        // The device target's settings live in its config, never here.
        [DEFAULT_PROFILE_ID]: { settings: { fontSize: 10 } },
        bogus: {},
      }),
    );
    vi.resetModules();
    const fresh = await import('./state.js');
    expect(fresh.getDisplaySettings(E1003)).toEqual({
      fontSize: 42,
      fontWeight: 0.4,
      cornerRadius: 3,
      padding: 0,
      showHeaders: false,
    });
    expect(fresh.getDisplaySettings(DEFAULT_PROFILE_ID).fontSize).toBe(38);
    expect(fresh.getLandscape()).toBe(true);

    localStorage.setItem('infobento-display-settings', '{not json');
    vi.resetModules();
    const broken = await import('./state.js');
    expect(broken.getDisplaySettings(E1003)).toEqual(DEVICE_DEFAULTS);
  });

  it('keeps Show Box Headers per Display; the device target saves it with its config', async () => {
    setDeviceProfile(E1003);
    expect(getShowHeaders()).toBe(false);
    setShowHeaders(true);
    setDeviceProfile(DEFAULT_PROFILE_ID);
    expect(getShowHeaders()).toBe(false);
    setDeviceProfile(E1003);
    expect(getShowHeaders()).toBe(true);

    // The device's own value is part of its saved config.
    setDeviceProfile(DEFAULT_PROFILE_ID);
    setShowHeaders(true);
    expect(JSON.parse(localStorage.getItem('infobento-config') ?? '{}')).toMatchObject({
      showHeaders: true,
    });
  });

  it('keeps Landscape per Display, for the device target too, and out of every config', () => {
    expect(getLandscape()).toBe(true);
    setLandscape(false);
    setDeviceProfile(E1003);
    expect(getLandscape()).toBe(true); // its own default, not the device's choice
    setLandscape(false);
    setDeviceProfile(DEFAULT_PROFILE_ID);
    setLandscape(true);
    setDeviceProfile(E1003);
    expect(getLandscape()).toBe(false);
    expect(localStorage.getItem('infobento-config') ?? '').not.toMatch(/landscape/i);
  });

  it('seeds Landscape from the single preference of earlier versions', async () => {
    localStorage.removeItem('infobento-display-settings'); // no choice of its own yet
    localStorage.setItem('infobento-landscape', 'false');
    vi.resetModules();
    const fresh = await import('./state.js');
    expect(fresh.getLandscape()).toBe(false);
    fresh.setDeviceProfile(E1003);
    expect(fresh.getLandscape()).toBe(false);
    fresh.setLandscape(true); // its own choice now wins over the legacy value
    expect(fresh.getLandscape()).toBe(true);
    fresh.setDeviceProfile(DEFAULT_PROFILE_ID);
    expect(fresh.getLandscape()).toBe(false);
  });

  it('selects the profile it reports', () => {
    setDeviceProfile(E1003);
    expect(getDeviceProfile().id).toBe(E1003);
  });
});

describe('divider position (#339)', () => {
  it('moves in 1% steps, clamped to 20–80', () => {
    const note = (id: number) => ({
      id,
      type: 'text' as const,
      label: 'Note',
      config: { content: 'x' },
    });
    setState((s) => {
      s.boxes = [note(901), note(902)];
    });
    mergeBoxes(901, 902);
    for (const [ratio, expected] of [
      [33, 33],
      [33.4, 33],
      [67, 67],
      [19, 20],
      [95, 80],
    ] as const) {
      setSplitRatio(901, ratio);
      expect(getBoxes()[0]?.splitRatio).toBe(expected);
    }
  });
});

describe('holidays rows from before locations (#358)', () => {
  const XMAS = { name: 'Christmas Day', date: '2026-12-25' };
  const legacyHolidays = (id: string, countryCode: string, data?: unknown) => ({
    id,
    type: 'holidays',
    label: 'Holidays',
    config: { type: 'holidays', countryCode, ...(data ? { data } : {}) },
  });

  it("take their country's name as the location, keeping that country's data", () => {
    const ok = loadConfig({
      boxes: [
        { id: '1', type: 'sun', label: 'Sun', config: { type: 'sun', city: 'Berlin' } },
        legacyHolidays('2', 'GB', XMAS),
      ],
      refreshesPerDay: 1,
    });
    expect(ok).toBe(true);
    expect(getBoxes()[1]?.config).toEqual({ city: 'United Kingdom', data: XMAS });
  });

  // PR #359 review: one shared location would merge them into one country.
  it('each keep their own country', () => {
    loadConfig({
      boxes: [legacyHolidays('1', 'DE'), legacyHolidays('2', 'jp')],
      refreshesPerDay: 1,
    });
    expect(getBoxes().map((b) => b.config)).toEqual([{ city: 'Germany' }, { city: 'Japan' }]);
  });

  it('are migrated on a localStorage-shaped (version-2) load too', () => {
    const ok = loadConfig({
      version: 2,
      boxes: [{ type: 'holidays', label: 'Holidays', config: { countryCode: 'GB', data: XMAS } }],
    });
    expect(ok).toBe(true);
    expect(getBoxes()[0]?.config).toEqual({ city: 'United Kingdom', data: XMAS });
  });

  // PR #359 review: a cloud/pairing/import load replaces the layout after
  // startup detection has run, so a row with no location and no code must take
  // the location the editor already knows rather than staying blank.
  it("take the current layout's location when they have neither location nor code", () => {
    setState((s) => {
      s.boxes = [{ id: 950, type: 'sun', label: 'Sun', config: { city: 'Reykjavik' } }];
    });
    loadConfig({
      version: 2,
      boxes: [{ type: 'holidays', label: 'Holidays', config: { city: '' } }],
    });
    expect(getBoxes()).toHaveLength(1);
    expect(getBoxes()[0]?.config).toEqual({ city: 'Reykjavik' });
  });

  it('leave a row that already has a location alone', () => {
    loadConfig({
      version: 2,
      boxes: [
        { type: 'sun', label: 'Sun', config: { city: 'Berlin' } },
        { type: 'holidays', label: 'Holidays', config: { city: 'Tokyo' } },
      ],
    });
    expect(getBoxes()[1]?.config).toEqual({ city: 'Tokyo' });
  });
});

describe('legacyHolidaysLocation', () => {
  it.each([
    ['GB', 'United Kingdom'],
    [' us ', 'United States'],
    ['XX', ''],
    ['GBR', ''],
    ['G/', ''],
    [undefined, ''],
  ])('maps %o to %o', (code, name) => {
    expect(legacyHolidaysLocation(code)).toBe(name);
  });
});

describe('holidays is a location row (#358)', () => {
  it('defaults a new box to the known location', () => {
    addBox('sun');
    updateConfig(getBoxes()[0]!.id, 'city', 'Oslo');
    addBox('holidays');
    expect(getBoxes()[1]?.config).toEqual({ city: 'Oslo' });
  });
});
