/**
 * Entry point for the InfoBento web configuration editor.
 * Wires up Add/Import/Export, registers render callbacks,
 * and performs the initial render.
 *
 * Routing: a single SPA entry. The default route is the editor; `/pair/:code`
 * (the device QR deep link) renders the pairing page instead (issue #74).
 */

import type { EditorBoxType } from './state';
import {
  addBox,
  BOX_TYPE_LABELS,
  CHIP_GROUPS,
  exportJSON,
  LOCATION_TYPES,
  getCornerRadius,
  getFontSize,
  getFontWeight,
  setFontWeight,
  getPadding,
  getShowHeaders,
  getDeviceProfile,
  importJSON,
  onPreviewRender,
  onRender,
  setCornerRadius,
  setFontSize,
  setPadding,
  setShowHeaders,
  setDeviceProfile,
  getRefreshesPerDay,
  setRefreshesPerDay,
  getActiveDevice,
  onPersistenceChange,
} from './state';
import { DEVICE_PROFILES } from '@infobento/core';
import { renderBoxList, decorateBoxList } from './components/box-list';
import {
  renderPreview,
  setPreviewOrientation,
  getPreviewOrientation,
  onRenderedBoxIds,
} from './components/preview';
import { requireConsent } from './components/consent';
import { openSignInDialog } from './components/sign-in';
import { openDevicesDialog } from './components/devices';
import { getSession, signOut, initCloudSync, restoreActiveDevice } from './cloud';
import { ensureLocationDefault } from './geolocation';
import { showAuthErrorBanner } from './auth-error';

/** Initialize the box editor (the default route). */
function initEditor(): void {
  // -- Render callbacks -----------------------------------------------------

  function renderAllPreviews(): void {
    renderPreview('eink-display');
  }

  function render(): void {
    renderBoxList('box-list');
    renderAllPreviews();
  }

  onRender(render);
  onPreviewRender(renderAllPreviews);
  // When a preview resolves (or the orientation changes), update the editor's
  // indicator showing which boxes rendered vs. were dropped (don't fit the panel).
  onRenderedBoxIds(decorateBoxList);

  // -- Add chips (grouped by theme; every chip stays available) --------------

  /** One palette chip. The whole control is the add action — a single click. */
  function makeChip(type: EditorBoxType): HTMLElement {
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'btn-add-chip';
    add.textContent = `+ ${BOX_TYPE_LABELS[type]}`;
    add.addEventListener('click', () => {
      addBox(type);
      // Location rows auto-detect (IP-based) when no location is known yet.
      if (LOCATION_TYPES.has(type)) void ensureLocationDefault();
    });
    return add;
  }

  function renderAddChips(): void {
    const addChips = document.getElementById('add-chips');
    if (!addChips) return;
    addChips.innerHTML = '';

    // Grouped, always-available chips (a box type can be added more than once).
    for (const group of CHIP_GROUPS) {
      const section = document.createElement('div');
      section.className = 'chip-group';
      const label = document.createElement('div');
      label.className = 'chip-group-label';
      label.textContent = group.label;
      const chips = document.createElement('div');
      chips.className = 'chip-group-chips';
      for (const type of group.types) chips.appendChild(makeChip(type));
      section.append(label, chips);
      addChips.appendChild(section);
    }
  }

  // -- Wire up header menu (Import / Export) -------------------------------

  const menuWrapper = document.getElementById('header-menu');
  const menuTrigger = document.getElementById('btn-menu');
  const menuDropdown = menuWrapper?.querySelector<HTMLElement>('.menu-dropdown') ?? null;

  function setMenuOpen(open: boolean): void {
    if (!menuTrigger || !menuDropdown) return;
    menuTrigger.setAttribute('aria-expanded', String(open));
    menuDropdown.classList.toggle('is-open', open);
  }

  menuTrigger?.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = menuTrigger.getAttribute('aria-expanded') === 'true';
    setMenuOpen(!isOpen);
  });

  document.addEventListener('click', (e) => {
    if (!menuWrapper) return;
    if (!menuWrapper.contains(e.target as Node)) setMenuOpen(false);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') setMenuOpen(false);
  });

  function wireMenuItem(id: string, action: () => void): void {
    document.getElementById(id)?.addEventListener('click', () => {
      setMenuOpen(false);
      action();
    });
  }

  wireMenuItem('btn-import', importJSON);
  wireMenuItem('btn-export', exportJSON);

  // -- Account / device menu (issue #76) ------------------------------------
  //
  // Sign-in routes through OAuth; once signed in, the Devices panel switches the
  // editor's persistence to a paired device. Visibility reflects session state.
  initCloudSync();

  function setHidden(id: string, hidden: boolean): void {
    document.getElementById(id)?.toggleAttribute('hidden', hidden);
  }

  // Save-target indicator (#284). A signed-in user can be saving to a device
  // or only to this browser, and the difference used to be invisible: after a
  // reload, edits silently stopped reaching the device. Signed out, local is
  // the only option, so the pill stays hidden rather than adding noise.
  let signedIn = false;

  function renderSaveTarget(): void {
    const el = document.getElementById('save-target');
    if (!el) return;
    const device = getActiveDevice();
    el.toggleAttribute('hidden', !signedIn);
    el.classList.toggle('is-local', device === null);
    // The pair code, never the device id: the id is the firmware's bearer secret.
    el.textContent = device ? `Saving to ${device.label ?? 'device'}` : 'Local only';
    el.title = device
      ? 'Edits are saved to this device.'
      : 'Edits are saved in this browser only. Choose a device under Menu → Devices.';
  }

  onPersistenceChange(renderSaveTarget);

  // Each refresh takes a number; a refresh that resumes after a newer one
  // started (e.g. sign-out during the reload restore) holds a stale session and
  // must not overwrite the newer result.
  let accountRefresh = 0;

  function refreshAccountMenu(options: { restoreDevice?: boolean } = {}): void {
    const refresh = ++accountRefresh;
    void getSession().then(async (session) => {
      if (refresh !== accountRefresh) return;
      setHidden('btn-signin', session.authenticated);
      setHidden('btn-devices', !session.authenticated);
      setHidden('btn-signout', !session.authenticated);
      // Re-select the device chosen before the reload. Awaited before the pill
      // appears so it doesn't flash "Local only" while the device loads.
      if (options.restoreDevice && session.authenticated) await restoreActiveDevice();
      if (refresh !== accountRefresh) return;
      signedIn = session.authenticated;
      renderSaveTarget();
    });
  }

  wireMenuItem('btn-signin', openSignInDialog);
  wireMenuItem('btn-devices', openDevicesDialog);
  wireMenuItem('btn-signout', () => {
    // Hide the pill first: signOut's exit to local mode would otherwise render
    // a brief amber "Local only" for a user who is no longer signed in.
    signedIn = false;
    renderSaveTarget();
    void signOut().then(() => refreshAccountMenu());
  });

  refreshAccountMenu({ restoreDevice: true });

  // Each Display keeps its own eInk settings and orientation, so a change of
  // Display re-reads every control that shows one (each control adds its own).
  const settingsRefreshers: Array<() => void> = [];

  // -- Wire up Show Box Headers toggle --------------------------------------

  const headersToggle = document.querySelector<HTMLInputElement>('#toggle-headers input');
  if (headersToggle) {
    const showHeaders = (): void => {
      headersToggle.checked = getShowHeaders();
    };
    showHeaders();
    settingsRefreshers.push(showHeaders);
    headersToggle.addEventListener('change', () => setShowHeaders(headersToggle.checked));
  }

  // -- Wire up Landscape toggle ---------------------------------------------

  const landscapeToggle = document.querySelector<HTMLInputElement>('#toggle-landscape input');
  if (landscapeToggle) {
    // Restore the persisted per-Display preference (defaults to landscape) so
    // the toggle survives reloads and matches the device's landscape output.
    const showOrientation = (): void => {
      landscapeToggle.checked = getPreviewOrientation();
    };
    showOrientation();
    settingsRefreshers.push(showOrientation);
    landscapeToggle.addEventListener('change', () =>
      setPreviewOrientation(landscapeToggle.checked),
    );
  }

  // -- Wire up Display (resolution) selector --------------------------------

  const profileSelect = document.querySelector<HTMLSelectElement>('#device-profile-select');
  if (profileSelect) {
    for (const profile of DEVICE_PROFILES) {
      const opt = document.createElement('option');
      opt.value = profile.id;
      opt.textContent = profile.label;
      profileSelect.appendChild(opt);
    }
    profileSelect.value = getDeviceProfile().id;
    profileSelect.addEventListener('change', () => {
      setDeviceProfile(profileSelect.value);
      for (const refresh of settingsRefreshers) refresh();
    });
  }

  // -- Wire up Refresh interval selector (#152) -----------------------------
  // Preset ladder: friendly intervals → refreshesPerDay counts (86400 / count).
  // 0 = off; 5760 ≈ a 15s interval, the bench-testing low end.
  const refreshSelect = document.querySelector<HTMLSelectElement>('#refresh-interval-select');
  if (refreshSelect) {
    const REFRESH_PRESETS: ReadonlyArray<[label: string, perDay: number]> = [
      ['Off', 0],
      ['Every 24 hours', 1],
      ['Every 12 hours', 2],
      ['Every 8 hours', 3],
      ['Every 6 hours', 4],
      ['Every 4 hours', 6],
      ['Every 2 hours', 12],
      ['Every hour', 24],
      ['Every 30 min', 48],
      ['Every 15 min', 96],
      ['Every 5 min', 288],
      ['Every minute', 1440],
      ['Every 15 sec (testing)', 5760],
    ];
    for (const [label, perDay] of REFRESH_PRESETS) {
      const opt = document.createElement('option');
      opt.value = String(perDay);
      opt.textContent = label;
      refreshSelect.appendChild(opt);
    }
    // Snap the stored value to the nearest preset so a custom/legacy count still
    // shows a sensible selection.
    const current = getRefreshesPerDay();
    const nearest = REFRESH_PRESETS.reduce(
      (best, [, perDay]) => (Math.abs(perDay - current) < Math.abs(best - current) ? perDay : best),
      REFRESH_PRESETS[0]?.[1] ?? 0,
    );
    refreshSelect.value = String(nearest);
    refreshSelect.addEventListener('change', () => setRefreshesPerDay(Number(refreshSelect.value)));
  }

  // -- Wire up Font Weight slider (1–9 → Inter static weight 100–900) -------

  const weightSlider = document.querySelector<HTMLInputElement>('#font-weight-slider');
  const weightDisplay = document.getElementById('font-weight-display');
  if (weightSlider) {
    const showWeight = (): void => {
      const v = Math.round(getFontWeight() * 10);
      weightSlider.value = String(v);
      if (weightDisplay) weightDisplay.textContent = String(v * 100); // show weight (100–900)
    };
    showWeight();
    settingsRefreshers.push(showWeight);
    weightSlider.addEventListener('input', () => {
      const n = Number(weightSlider.value);
      if (weightDisplay) weightDisplay.textContent = String(n * 100);
      setFontWeight(n / 10);
    });
  }

  // -- Wire up Font Size stepper --------------------------------------------

  function wireStepper(
    decId: string,
    incId: string,
    displayId: string,
    getter: () => number,
    setter: (v: number) => void,
    min: number,
    max: number,
    step: number,
    format: (v: number) => string,
  ): void {
    const decBtn = document.getElementById(decId);
    const incBtn = document.getElementById(incId);
    const display = document.getElementById(displayId);
    if (!decBtn || !incBtn || !display) return;

    const refresh = (): void => {
      display.textContent = format(getter());
    };
    refresh();
    settingsRefreshers.push(refresh);

    decBtn.addEventListener('click', () => {
      setter(Math.max(min, getter() - step));
      refresh();
    });
    incBtn.addEventListener('click', () => {
      setter(Math.min(max, getter() + step));
      refresh();
    });
  }

  wireStepper(
    'font-size-dec',
    'font-size-inc',
    'font-size-display',
    getFontSize,
    setFontSize,
    8,
    42,
    2,
    (v) => `${String(v)}px`,
  );
  wireStepper(
    'corner-radius-dec',
    'corner-radius-inc',
    'corner-radius-display',
    getCornerRadius,
    setCornerRadius,
    0,
    7,
    1,
    String,
  );
  wireStepper(
    'padding-dec',
    'padding-inc',
    'padding-display',
    getPadding,
    setPadding,
    0,
    10,
    1,
    String,
  );

  // -- Version stamp --------------------------------------------------------

  const versionEl = document.getElementById('app-version');
  if (versionEl) versionEl.textContent = `v${__APP_VERSION__}`;

  // -- Initial render (after consent) ---------------------------------------

  // The chip palette is derived entirely from the static CHIP_GROUPS constant,
  // so it is built once here rather than torn down and rebuilt on every render.
  renderAddChips();

  // Render once so the editor is visible behind the dialog (greyed by overlay),
  // then await consent before the user can interact.
  render();
  void requireConsent().then(() => {
    // A failed OAuth start lands back here as /?auth_error=… — surface it once
    // the consent gate is cleared (the user who clicked "Sign in" has already
    // consented, so this fires immediately for them). See #118.
    showAuthErrorBanner();
    void ensureLocationDefault();
  });
}

// -- Route dispatch ---------------------------------------------------------

const pairMatch = /^\/pair\/(.+)$/.exec(window.location.pathname);
if (pairMatch) {
  const raw = pairMatch[1] ?? '';
  // A corrupt/hand-crafted QR can produce malformed percent-encoding, which
  // makes decodeURIComponent throw — fall back to the raw segment so the page
  // still renders (and shows a clean "unknown code" message) rather than
  // crashing SPA init.
  let code = raw;
  try {
    code = decodeURIComponent(raw);
  } catch {
    code = raw;
  }
  void import('./pair').then((m) => m.renderPairPage(code));
} else {
  initEditor();
}
