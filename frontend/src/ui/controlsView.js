// Top-bar beacon/clock, rail toggles, mobile 3-tab switcher, bottom mission dock,
// fullscreen toggle, globe notices, footer attribution, and keyboard shortcuts.

import { getImageryMode } from "../config.js";
import { hasAnyKey, setText, setToggle } from "./dom.js";

const BEACON_COLORS = {
  online: "#2EE59D",
  connecting: "#F5B74F",
  warn: "#F5B74F",
  offline: "#F76E7C"
};

const WATCH_BEACON = ["backendTone", "backendLabel"];
const WATCH_RAILS = ["leftOpen", "rightOpen"];
const WATCH_DOCK = ["isTracking", "showOrbit", "showTrail", "showGroundTrack", "globeReady", "apiMode"];
const WATCH_NOTICES = ["loadingText", "globeNotice", "globeError"];
const WATCH_FOOTER = ["propagationModel", "fleetStatusText", "imageryModeId"];

function isFullscreenSupported() {
  return Boolean(document.fullscreenEnabled || document.webkitFullscreenEnabled);
}

function getFullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}

export function createControlsView(
  els,
  store,
  {
    onToggleTrack,
    onToggleOrbit,
    onToggleTrail,
    onToggleGround,
    onResetCamera,
    onFocusSearch
  }
) {
  const cleanups = [];
  const desktopMql =
    typeof window.matchMedia === "function" ? window.matchMedia("(min-width: 1024px)") : null;

  const bind = (target, event, handler) => {
    if (!target) return;
    target.addEventListener(event, handler);
    cleanups.push(() => target.removeEventListener(event, handler));
  };

  function updateClock() {
    const iso = new Date().toISOString();
    if (els.utcClock) {
      els.utcClock.textContent = iso.slice(11, 19);
      els.utcClock.dateTime = iso;
    }
    if (els.utcDate) els.utcDate.textContent = iso.slice(0, 10);
  }

  function renderBeacon() {
    const s = store.get();
    const color = BEACON_COLORS[s.backendTone] || BEACON_COLORS.connecting;
    if (els.apiBeaconDot) {
      els.apiBeaconDot.style.backgroundColor = color;
      els.apiBeaconDot.style.boxShadow = `0 0 8px ${color}`;
    }
    if (els.apiBeaconLabel) {
      els.apiBeaconLabel.textContent = s.backendLabel;
      els.apiBeaconLabel.style.color = color;
    }
  }

  function renderRails() {
    const s = store.get();
    const isDesktop = desktopMql ? desktopMql.matches : window.innerWidth >= 1024;

    if (els.app) {
      els.app.dataset.leftOpen = String(s.leftOpen);
      els.app.dataset.rightOpen = String(s.rightOpen);
    }
    if (els.railLeft) {
      els.railLeft.dataset.open = String(s.leftOpen);
      els.railLeft.inert = isDesktop && !s.leftOpen;
    }
    if (els.railRight) {
      els.railRight.dataset.open = String(s.rightOpen);
      els.railRight.inert = isDesktop && !s.rightOpen;
    }
    setToggle(els.btnNavDirectory, s.leftOpen);
    setToggle(els.btnNavTelemetry, s.rightOpen);
  }

  function renderMobileTab() {
    const tab = store.get().mobileTab;
    if (els.workspace) els.workspace.dataset.mobileTab = tab;
    setToggle(els.tabTelemetry, tab === "telemetry", "aria-selected");
    setToggle(els.tabMission, tab === "mission", "aria-selected");
    setToggle(els.tabDirectory, tab === "directory", "aria-selected");
  }

  function renderDock() {
    const s = store.get();
    const isLegacy = s.apiMode === "legacy-iss";

    setToggle(els.btnTrack, s.isTracking);
    setText(els.btnTrackLabel, s.isTracking ? "Stop Tracking" : "Track");
    if (els.btnTrack) {
      els.btnTrack.disabled = !s.globeReady;
      els.btnTrack.title = s.isTracking
        ? "Release camera lock (Esc)"
        : "Lock camera to track the selected satellite";
      els.btnTrack.setAttribute(
        "aria-label",
        s.isTracking ? "Stop tracking selected satellite" : "Track selected satellite"
      );
    }

    setToggle(els.btnOrbit, s.showOrbit && !isLegacy);
    if (els.btnOrbit) {
      els.btnOrbit.disabled = !s.globeReady || isLegacy;
      els.btnOrbit.title = isLegacy
        ? "Predicted orbital trajectory requires the multi-satellite API"
        : "Show or hide predicted 3D orbital trajectory";
    }

    setToggle(els.btnTrail, s.showTrail);
    if (els.btnTrail) els.btnTrail.disabled = !s.globeReady;

    setToggle(els.btnGround, s.showGroundTrack);
    if (els.btnGround) {
      els.btnGround.disabled = isLegacy && !s.globeReady;
      els.btnGround.title = isLegacy
        ? "Show or hide nadir ground indicator"
        : "Show or hide ground track and nadir indicator";
    }

    if (els.btnReset) els.btnReset.disabled = !s.globeReady;
  }

  function syncFullscreen() {
    if (!els.btnFullscreen) return;
    if (!isFullscreenSupported()) {
      els.btnFullscreen.hidden = true;
      return;
    }
    const active = Boolean(getFullscreenElement());
    els.btnFullscreen.hidden = false;
    setToggle(els.btnFullscreen, active);
    if (els.iconFsEnter) els.iconFsEnter.hidden = active;
    if (els.iconFsExit) els.iconFsExit.hidden = !active;
    els.btnFullscreen.title = active ? "Exit fullscreen" : "Fullscreen";
  }

  function renderNotices() {
    const s = store.get();
    if (els.globeLoading) {
      els.globeLoading.hidden = !s.loadingText;
      if (s.loadingText) setText(els.globeLoadingText, s.loadingText);
    }
    if (els.globeError) {
      els.globeError.hidden = !s.globeError;
      if (s.globeError) setText(els.globeError, s.globeError);
    }
    if (els.globeNotice) {
      const showWarn = Boolean(s.globeNotice && !s.globeError);
      els.globeNotice.hidden = !showWarn;
      if (showWarn) setText(els.globeNotice, s.globeNotice);
    }
  }

  function renderFooter() {
    const s = store.get();
    const mode = getImageryMode(s.imageryModeId);
    setText(els.footerModel, s.propagationModel || "SGP4/SDP4");
    setText(els.footerFleet, s.fleetStatusText, "---");
    if (els.footerImageryLink) {
      els.footerImageryLink.textContent = mode.attributionText;
      els.footerImageryLink.href = mode.attributionUrl;
    }
  }

  bind(els.btnNavDirectory, "click", () => store.set({ leftOpen: !store.get().leftOpen }));
  bind(els.btnNavTelemetry, "click", () => store.set({ rightOpen: !store.get().rightOpen }));

  bind(els.tabTelemetry, "click", () => store.set({ mobileTab: "telemetry" }));
  bind(els.tabMission, "click", () => store.set({ mobileTab: "mission" }));
  bind(els.tabDirectory, "click", () => store.set({ mobileTab: "directory" }));

  bind(els.btnTrack, "click", () => onToggleTrack?.());
  bind(els.btnOrbit, "click", () => onToggleOrbit?.());
  bind(els.btnTrail, "click", () => onToggleTrail?.());
  bind(els.btnGround, "click", () => onToggleGround?.());
  bind(els.btnReset, "click", () => onResetCamera?.());

  bind(els.btnFullscreen, "click", () => {
    if (!isFullscreenSupported()) return;
    if (getFullscreenElement()) {
      void (document.exitFullscreen?.() || document.webkitExitFullscreen?.())?.catch?.(() => {});
    } else {
      const target = els.app || document.documentElement;
      void (target.requestFullscreen?.() || target.webkitRequestFullscreen?.())?.catch?.(() => {});
    }
  });
  bind(document, "fullscreenchange", syncFullscreen);
  bind(document, "webkitfullscreenchange", syncFullscreen);

  if (desktopMql?.addEventListener) {
    desktopMql.addEventListener("change", renderRails);
    cleanups.push(() => desktopMql.removeEventListener("change", renderRails));
  }

  bind(document, "keydown", (e) => {
    const tag = e.target?.tagName;
    const isInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    if (e.key === "/" && !isInput && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      if (window.innerWidth < 768) store.set({ mobileTab: "directory" });
      if (!store.get().leftOpen) store.set({ leftOpen: true });
      onFocusSearch?.();
    } else if (e.key === "Escape" && !isInput) {
      if (store.get().settingsOpen) {
        store.set({ settingsOpen: false });
        els.btnSettings?.focus();
      } else if (store.get().isTracking) {
        onToggleTrack?.();
      }
    }
  });

  updateClock();
  const clockId = setInterval(updateClock, 1000);
  cleanups.push(() => clearInterval(clockId));

  const unsubscribe = store.subscribe((_s, _prev, keys) => {
    if (hasAnyKey(keys, WATCH_BEACON)) renderBeacon();
    if (hasAnyKey(keys, WATCH_RAILS)) renderRails();
    if (keys.includes("mobileTab")) renderMobileTab();
    if (hasAnyKey(keys, WATCH_DOCK)) renderDock();
    if (hasAnyKey(keys, WATCH_NOTICES)) renderNotices();
    if (hasAnyKey(keys, WATCH_FOOTER)) renderFooter();
  });

  renderBeacon();
  renderRails();
  renderMobileTab();
  renderDock();
  syncFullscreen();
  renderNotices();
  renderFooter();

  return {
    destroy() {
      unsubscribe();
      while (cleanups.length > 0) cleanups.pop()?.();
    }
  };
}
