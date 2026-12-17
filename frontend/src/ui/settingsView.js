// Settings popover view: imagery layer switcher, solar lighting, fleet/label
// switches, automatic polling toggle, API diagnostics, and reconnect action.

import { getImageryMode } from "../config.js";
import { hasAnyKey, setText, setToggle } from "./dom.js";

const WATCH_KEYS = [
  "settingsOpen",
  "imageryModeId",
  "lightingEnabled",
  "showFleet",
  "showLabels",
  "autoRefresh",
  "cadenceMs",
  "apiMode",
  "apiConfigured",
  "apiBaseUrl",
  "globeReady"
];

function formatApiMode(s) {
  if (!s.apiConfigured) return "Unconfigured";
  if (s.apiMode === "multi") return "Multi-satellite v2";
  if (s.apiMode === "legacy-iss") return "Legacy ISS-only";
  return "Detecting…";
}

export function createSettingsView(
  els,
  store,
  config,
  {
    onSelectImagery,
    onToggleLighting,
    onToggleFleet,
    onToggleLabels,
    onToggleAutoRefresh,
    onReconnect
  }
) {
  const cleanups = [];
  const bind = (target, event, handler) => {
    if (!target) return;
    target.addEventListener(event, handler);
    cleanups.push(() => target.removeEventListener(event, handler));
  };

  function setSwitch(el, checked) {
    if (!el) return;
    el.setAttribute("aria-checked", String(Boolean(checked)));
  }

  for (const btn of els.imageryButtons) {
    const mode = getImageryMode(btn.dataset.imageryMode);
    btn.title = mode.tooltip;
    bind(btn, "click", () => {
      const id = btn.dataset.imageryMode;
      if (id && id !== store.get().imageryModeId) onSelectImagery?.(id);
    });
  }

  function render() {
    const s = store.get();
    const mode = getImageryMode(s.imageryModeId);
    const isLegacy = s.apiMode === "legacy-iss";

    if (els.settingsPopover) els.settingsPopover.hidden = !s.settingsOpen;
    setToggle(els.btnSettings, s.settingsOpen, "aria-expanded");

    for (const btn of els.imageryButtons) {
      setToggle(btn, btn.dataset.imageryMode === mode.id);
      btn.disabled = !s.globeReady;
    }

    setSwitch(els.swLighting, s.lightingEnabled && mode.enableLighting);
    if (els.swLighting) {
      els.swLighting.disabled = !s.globeReady || !mode.enableLighting;
      els.swLighting.title = mode.enableLighting
        ? "Toggle solar day/night illumination and city lights"
        : "Day/night lighting applies to Orbital and Clouds imagery";
    }

    setSwitch(els.swFleet, s.showFleet);
    if (els.swFleet) {
      els.swFleet.disabled = !s.globeReady || isLegacy;
      const row = els.swFleet.closest(".vgr-switch-row");
      if (row) row.hidden = isLegacy;
    }

    setSwitch(els.swLabels, s.showLabels);
    if (els.swLabels) {
      els.swLabels.disabled = !s.globeReady || isLegacy || !s.showFleet;
      const row = els.swLabels.closest(".vgr-switch-row");
      if (row) row.hidden = isLegacy;
    }

    setSwitch(els.swAutorefresh, s.autoRefresh);
    if (els.swAutorefresh) els.swAutorefresh.disabled = !s.apiConfigured;

    const posSec = Math.round(s.cadenceMs / 1000);
    const fleetSec = Math.round(config.fleetRefreshMs / 1000);
    setText(
      els.setCadence,
      !s.apiConfigured
        ? "Disabled"
        : !s.autoRefresh
          ? "Paused (manual)"
          : isLegacy
            ? `${posSec}s`
            : `${posSec}s pos · ${fleetSec}s fleet`
    );
    setText(els.setApiMode, formatApiMode(s));
    setText(els.setApiUrl, s.apiBaseUrl || "Not set");
    if (els.btnReconnect) els.btnReconnect.disabled = !s.apiConfigured;
  }

  bind(els.btnSettings, "click", () => store.set({ settingsOpen: !store.get().settingsOpen }));
  bind(els.btnSettingsClose, "click", () => {
    store.set({ settingsOpen: false });
    els.btnSettings?.focus();
  });

  bind(document, "pointerdown", (e) => {
    if (!store.get().settingsOpen) return;
    if (els.settingsPopover?.contains(e.target) || els.btnSettings?.contains(e.target)) return;
    store.set({ settingsOpen: false });
  });

  bind(els.swLighting, "click", () => onToggleLighting?.());
  bind(els.swFleet, "click", () => onToggleFleet?.());
  bind(els.swLabels, "click", () => onToggleLabels?.());
  bind(els.swAutorefresh, "click", () => onToggleAutoRefresh?.());
  bind(els.btnReconnect, "click", () => onReconnect?.());

  const unsubscribe = store.subscribe((_s, _prev, keys) => {
    if (hasAnyKey(keys, WATCH_KEYS)) render();
  });

  render();
  return {
    destroy() {
      unsubscribe();
      while (cleanups.length > 0) cleanups.pop()?.();
    }
  };
}
