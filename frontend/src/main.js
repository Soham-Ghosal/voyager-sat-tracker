// VOYAGER SAT TRACKER — Application Orchestrator
// Coordinates the multi-satellite FastAPI client, CesiumJS globe, and UI panels.

import "./style.css";
import { ApiError, createSingleFlight, createVoyagerApi } from "./api.js";
import { getCategoryStyle, getImageryMode, loadConfig } from "./config.js";
import { CesiumGlobe } from "./globe.js";
import { computeBackoffDelay, validatePositionPayload } from "./telemetry.js";
import { createCatalogPanel } from "./ui/catalogPanel.js";
import { createTelemetryPanel } from "./ui/telemetryPanel.js";

const config = loadConfig();
const api = createVoyagerApi({
  baseUrl: config.apiBaseUrl || "",
  timeoutMs: config.requestTimeoutMs
});

const $ = (id) => document.getElementById(id);

const ui = {
  cesiumContainer: $("cesiumContainer"),
  globeLoading: $("globe-loading"),
  globeLoadingText: $("globe-loading-text"),
  globeNotice: $("globe-notice"),
  globeError: $("globe-error"),
  backendStatusDot: $("backend-status-dot"),
  backendStatusLabel: $("backend-status-label"),
  utcDate: $("utc-date"),
  utcClock: $("utc-clock"),
  headerTargetDot: $("header-target-dot"),
  headerTargetName: $("header-target-name"),
  headerTargetId: $("header-target-id"),
  headerTargetRegime: $("header-target-regime"),
  btnToggleLeft: $("btn-toggle-left"),
  btnToggleRight: $("btn-toggle-right"),
  panelCatalog: $("panel-catalog"),
  panelTelemetry: $("panel-telemetry"),
  panelsGrid: $("panels-grid"),
  tabTelemetry: $("tab-telemetry"),
  tabCatalog: $("tab-catalog"),
  btnTrackSat: $("btn-track-sat"),
  trackButtonLabel: $("track-button-label"),
  btnToggleOrbit: $("btn-toggle-orbit"),
  btnToggleGround: $("btn-toggle-ground"),
  btnToggleFleet: $("btn-toggle-fleet"),
  btnToggleLabels: $("btn-toggle-labels"),
  btnResetView: $("btn-reset-view"),
  footerModel: $("footer-model"),
  footerFleetStatus: $("footer-fleet-status"),
  footerImageryLink: $("footer-imagery-link"),
  catalog: {
    catalogCount: $("catalog-count"),
    searchInput: $("satellite-search"),
    searchClear: $("satellite-search-clear"),
    categoryFilters: $("category-filters"),
    satelliteList: $("satellite-list"),
    missionCategoryDot: $("mission-category-dot"),
    missionCategory: $("mission-category"),
    missionTitle: $("mission-title"),
    missionSubtitle: $("mission-subtitle"),
    missionStatusBadge: $("mission-status-badge"),
    missionStatusDot: $("mission-status-dot"),
    missionStatusText: $("mission-status-text"),
    missionDescription: $("mission-description"),
    noradId: $("norad-id"),
    cosparId: $("cospar-id"),
    orbitClass: $("orbit-class"),
    launchDate: $("launch-date"),
    operatorName: $("operator-name"),
    dataSource: $("data-source")
  },
  telemetry: {
    statusDot: $("telemetry-status-dot"),
    statusLabel: $("telemetry-status-label"),
    altitude: $("altitude-value"),
    speed: $("speed-value"),
    latitude: $("latitude-value"),
    longitude: $("longitude-value"),
    groundTrackCaption: $("ground-track-caption"),
    groundTrackPlot: $("ground-track-plot"),
    inclination: $("inclination-value"),
    period: $("period-value"),
    eccentricity: $("eccentricity-value"),
    raan: $("raan-value"),
    meanAnomaly: $("mean-anomaly-value"),
    meanMotion: $("mean-motion-value"),
    perigee: $("perigee-value"),
    apogee: $("apogee-value"),
    freshnessBadge: $("freshness-badge"),
    epochValue: $("epoch-value"),
    calcTimestamp: $("calc-timestamp"),
    cacheStatus: $("cache-status"),
    trackingMessage: $("tracking-message"),
    retryButton: $("btn-retry-connection")
  }
};

const STATUS_COLORS = {
  online: "#34D399",
  connecting: "#FBBF24",
  degraded: "#FBBF24",
  offline: "#F87171"
};

const state = {
  globe: null,
  hasGlobeInitError: false,
  selectedNoradId: config.defaultNoradId,
  selectionVersion: 0,
  selectionAbort: null,
  appAbort: new AbortController(),
  isBackendOnline: false,
  lastBackendTone: null,
  hasLoadedCatalog: false,
  hasValidSelectedPosition: false,
  pendingFocusOnFix: false,
  lastOrbitalFetchMs: 0,
  lastOrbitPathFetchMs: 0,
  positionIntervalMs: config.defaultPositionRefreshMs,
  positionRetryAfterMs: 0,
  fleetRetryAfterMs: 0,
  consecutiveHealthFailures: 0,
  consecutivePositionFailures: 0,
  consecutiveFleetFailures: 0,
  showOrbit: true,
  showGroundTrack: true,
  showFleet: true,
  showLabels: true,
  isTracking: false,
  imageryModeId: "orbital",
  fleetPositions: new Map(), // noradId -> parsed position
  timers: {
    clock: null,
    position: null,
    fleet: null,
    health: null
  },
  isStarted: false,
  isDestroyed: false,
  cleanups: []
};

// ==========================================
// HELPERS
// ==========================================

function isAbortError(error) {
  return state.isDestroyed || (error instanceof ApiError && error.isAbort);
}

function isPageHidden() {
  return typeof document !== "undefined" && document.hidden;
}

function clearTimer(key) {
  if (state.timers[key] !== null) {
    clearTimeout(state.timers[key]);
    state.timers[key] = null;
  }
}

function setBackendStatus(tone, label) {
  const color = STATUS_COLORS[tone] || STATUS_COLORS.connecting;
  if (ui.backendStatusDot) {
    ui.backendStatusDot.style.backgroundColor = color;
    ui.backendStatusDot.style.boxShadow = `0 0 8px ${color}`;
  }
  if (ui.backendStatusLabel) {
    ui.backendStatusLabel.textContent = label;
    ui.backendStatusLabel.style.color = color;
  }
}

function setGlobeLoading(visible, text = "Propagating orbit...") {
  if (!ui.globeLoading) return;
  if (text && ui.globeLoadingText) ui.globeLoadingText.textContent = text;
  ui.globeLoading.hidden = !visible;
}

function showGlobeNotice(message) {
  if (!ui.globeNotice || state.hasGlobeInitError) return;
  ui.globeNotice.textContent = message;
  ui.globeNotice.hidden = false;
}

function hideGlobeNotice() {
  if (ui.globeNotice) ui.globeNotice.hidden = true;
}

function updateHeaderTarget(sat, noradId) {
  const style = getCategoryStyle(sat?.category);
  if (ui.headerTargetDot) ui.headerTargetDot.style.backgroundColor = style.color;
  if (ui.headerTargetName) {
    ui.headerTargetName.textContent = sat?.catalog_name || sat?.name || `NORAD ${noradId}`;
  }
  if (ui.headerTargetId) ui.headerTargetId.textContent = String(noradId);
  if (ui.headerTargetRegime) ui.headerTargetRegime.textContent = sat?.orbit_regime || "—";
}

function updateUTCClock() {
  const now = new Date();
  const iso = now.toISOString();
  if (ui.utcClock) {
    ui.utcClock.textContent = iso.slice(11, 19);
    ui.utcClock.dateTime = iso;
  }
  if (ui.utcDate) {
    ui.utcDate.textContent = iso.slice(0, 10);
  }
}

function syncToggleButton(btn, active) {
  if (!btn) return;
  btn.dataset.active = String(active);
  btn.setAttribute("aria-pressed", String(active));
}

function setTrackingUi(active) {
  state.isTracking = Boolean(active);
  syncToggleButton(ui.btnTrackSat, state.isTracking);
  if (ui.trackButtonLabel) {
    ui.trackButtonLabel.textContent = state.isTracking ? "Tracking" : "Track";
  }
}

function setImageryUi(modeId) {
  const mode = getImageryMode(modeId);
  state.imageryModeId = mode.id;
  document.querySelectorAll("[data-imagery-mode]").forEach((btn) => {
    const active = btn.dataset.imageryMode === mode.id;
    btn.dataset.active = String(active);
    btn.setAttribute("aria-pressed", String(active));
  });
  if (ui.footerImageryLink) {
    ui.footerImageryLink.textContent = mode.attributionText;
    ui.footerImageryLink.href = mode.attributionUrl;
  }
  state.globe?.setImageryMode(mode.id);
}

function setMobileTab(tabName) {
  const active = tabName === "catalog" ? "catalog" : "telemetry";
  if (ui.panelsGrid) ui.panelsGrid.dataset.mobileTab = active;
  if (ui.tabTelemetry) {
    ui.tabTelemetry.dataset.active = String(active === "telemetry");
    ui.tabTelemetry.setAttribute("aria-selected", String(active === "telemetry"));
  }
  if (ui.tabCatalog) {
    ui.tabCatalog.dataset.active = String(active === "catalog");
    ui.tabCatalog.setAttribute("aria-selected", String(active === "catalog"));
  }
}

function toggleDesktopPanel(panel, button) {
  if (!panel || !button) return;
  const currentlyCollapsed = panel.dataset.collapsed === "true";
  const nextCollapsed = !currentlyCollapsed;
  panel.dataset.collapsed = String(nextCollapsed);
  syncToggleButton(button, !nextCollapsed);
}

// ==========================================
// UI COMPONENTS
// ==========================================

const catalogPanel = createCatalogPanel(ui.catalog, {
  onSelect: (sat) => {
    void selectSatellite(sat.norad_id, { flyTo: true });
    if (window.innerWidth < 768) {
      setMobileTab("telemetry");
    }
  },
  onRetry: () => {
    void triggerImmediateSync();
  }
});

const telemetryPanel = createTelemetryPanel(ui.telemetry, {
  onRetry: () => {
    void triggerImmediateSync();
  }
});

// ==========================================
// NETWORK TASKS
// ==========================================

const healthTask = createSingleFlight(async () => {
  try {
    const health = await api.getHealth(state.appAbort.signal);
    const healthy = health?.status?.toLowerCase() === "healthy";
    const wasOffline = state.lastBackendTone === "offline";

    state.isBackendOnline = healthy;
    state.consecutiveHealthFailures = 0;

    const nextTone = healthy ? "online" : "connecting";
    if (state.lastBackendTone !== nextTone) {
      state.lastBackendTone = nextTone;
      if (healthy) {
        console.info("VOYAGER: Backend API is online.");
      }
    }
    setBackendStatus(nextTone, healthy ? "API ONLINE" : "API CHECK");

    if (healthy && wasOffline) {
      state.consecutivePositionFailures = 0;
      state.consecutiveFleetFailures = 0;
      state.positionRetryAfterMs = 0;
      state.fleetRetryAfterMs = 0;
    }

    return { healthy, recovered: healthy && wasOffline };
  } catch (error) {
    if (isAbortError(error)) return { healthy: false, recovered: false };

    state.isBackendOnline = false;
    state.consecutiveHealthFailures += 1;

    if (state.lastBackendTone !== "offline") {
      state.lastBackendTone = "offline";
      console.error("VOYAGER: Backend health check failed.", error.message);
    }

    setBackendStatus("offline", "API OFFLINE");
    telemetryPanel.setStatus("offline", "OFFLINE");
    telemetryPanel.setFeedback(
      state.hasValidSelectedPosition
        ? "Backend API is unreachable. Showing the last calculated position."
        : "Backend API is unreachable. Start the FastAPI server or check connection.",
      { tone: "error", showRetry: true }
    );
    if (!state.hasLoadedCatalog) {
      catalogPanel.setError("Unable to reach the Voyager backend API to load the satellite catalog.");
    }
    if (ui.footerFleetStatus) ui.footerFleetStatus.textContent = "API offline";
    return { healthy: false, recovered: false };
  }
});

const catalogTask = createSingleFlight(async () => {
  try {
    const data = await api.getSatellites({ limit: 100 }, state.appAbort.signal);
    const satellites = Array.isArray(data?.satellites) ? data.satellites : [];
    const categories = Array.isArray(data?.categories) ? data.categories : [];

    catalogPanel.setCatalog(satellites, categories);
    state.hasLoadedCatalog = true;

    const preferred =
      satellites.find((s) => s.norad_id === state.selectedNoradId) || satellites[0];
    if (preferred) {
      state.selectedNoradId = preferred.norad_id;
      const style = getCategoryStyle(preferred.category);
      telemetryPanel.setAccentColor(style.color);
      catalogPanel.setSelected(preferred.norad_id);
      updateHeaderTarget(preferred, preferred.norad_id);
      state.globe?.setSelectedSatellite(preferred.norad_id, {
        category: preferred.category,
        orbitRegime: preferred.orbit_regime
      });
      state.positionIntervalMs =
        Math.max(preferred.recommended_update_interval_seconds || 5, 1) * 1000;
    }

    if (ui.footerFleetStatus) {
      ui.footerFleetStatus.textContent = `${satellites.length} cataloged`;
    }
    return true;
  } catch (error) {
    if (isAbortError(error)) return false;
    console.error("VOYAGER: Failed to load satellite catalog.", error.message);
    catalogPanel.setError("Could not load satellite catalog from the backend.");
    return false;
  }
});

function applySelectedPosition(parsed, { appendTrail = true } = {}) {
  const sat = catalogPanel.getSatellite(parsed.noradId ?? state.selectedNoradId);
  const label = sat?.catalog_name || sat?.short_name || parsed.satellite;
  const category = sat?.category || parsed.category || "";
  const orbitRegime = sat?.orbit_regime || "LEO";

  state.hasValidSelectedPosition = true;
  state.consecutivePositionFailures = 0;
  state.positionRetryAfterMs = 0;
  state.fleetPositions.set(state.selectedNoradId, parsed);

  if (parsed.recommendedUpdateIntervalSeconds) {
    state.positionIntervalMs = Math.max(parsed.recommendedUpdateIntervalSeconds, 1) * 1000;
  }

  telemetryPanel.renderPosition(parsed);
  catalogPanel.updatePropagationModel(parsed.propagationModel);
  if (ui.footerModel) ui.footerModel.textContent = parsed.propagationModel;

  state.globe?.upsertSatellitePosition({
    noradId: state.selectedNoradId,
    label,
    category,
    orbitRegime,
    latitude: parsed.latitude,
    longitude: parsed.longitude,
    altitudeKm: parsed.altitudeKm,
    timeUtc: parsed.timeUtc,
    timestampMs: parsed.timestampMs,
    appendTrail
  });

  if (state.pendingFocusOnFix) {
    state.pendingFocusOnFix = false;
    state.globe?.focusOnPosition({
      longitude: parsed.longitude,
      latitude: parsed.latitude,
      orbitRegime,
      altitudeKm: parsed.altitudeKm
    });
  }
}

async function fetchSelectedPosition(version, signal) {
  const noradId = state.selectedNoradId;
  try {
    const raw = await api.getPosition(noradId, { recordTrail: true }, signal);
    if (version !== state.selectionVersion || state.isDestroyed) return false;
    const parsed = validatePositionPayload(raw);
    state.isBackendOnline = true;
    state.lastBackendTone = "online";
    setBackendStatus("online", "API ONLINE");
    applySelectedPosition(parsed, { appendTrail: true });
    console.debug("VOYAGER: Position updated", noradId, parsed.timeUtc);
    return true;
  } catch (error) {
    if (isAbortError(error) || version !== state.selectionVersion) return false;

    state.consecutivePositionFailures += 1;
    state.positionRetryAfterMs =
      error instanceof ApiError && error.retryAfterSeconds !== null
        ? error.retryAfterSeconds * 1000
        : 0;

    if (state.consecutivePositionFailures === 1) {
      console.error(`VOYAGER: Position fetch failed for NORAD ${noradId}.`, error.message);
    }

    const isNetwork = error instanceof ApiError && error.isNetworkError;
    const isRateLimited = error instanceof ApiError && error.status === 429;
    const isUpstream = error instanceof ApiError && (error.status === 502 || error.status === 503);

    if (isNetwork) {
      state.isBackendOnline = false;
      state.lastBackendTone = "offline";
      setBackendStatus("offline", "API OFFLINE");
      telemetryPanel.setStatus("offline", "OFFLINE");
      telemetryPanel.setFeedback(
        state.hasValidSelectedPosition
          ? "Backend API is unreachable. Showing the last calculated position."
          : "Backend API is unreachable.",
        { tone: "error", showRetry: true }
      );
    } else if (isRateLimited) {
      telemetryPanel.setStatus("warn", "RATE LIMIT");
      telemetryPanel.setFeedback(
        error.message || "API rate limit reached. Waiting before retrying.",
        { tone: "warn", showRetry: false }
      );
    } else if (isUpstream) {
      telemetryPanel.setStatus("warn", "UNAVAILABLE");
      telemetryPanel.setFeedback(
        state.hasValidSelectedPosition
          ? "CelesTrak orbital data is temporarily unavailable. Showing the last valid position."
          : "CelesTrak orbital data is temporarily unavailable. Retrying automatically.",
        { tone: "warn", showRetry: true }
      );
    } else {
      telemetryPanel.setStatus("warn", "DEGRADED");
      telemetryPanel.setFeedback(
        error.message || "Unable to propagate position for this satellite.",
        { tone: "error", showRetry: true }
      );
    }
    return false;
  }
}

async function fetchSelectedOrbitalData(version, signal) {
  const noradId = state.selectedNoradId;
  try {
    const data = await api.getOrbitalData(noradId, signal);
    if (version !== state.selectionVersion || state.isDestroyed) return false;
    telemetryPanel.renderOrbitalData(data);
    state.lastOrbitalFetchMs = Date.now();
    return true;
  } catch (error) {
    if (isAbortError(error) || version !== state.selectionVersion) return false;
    console.warn(`VOYAGER: Orbital data unavailable for NORAD ${noradId}.`, error.message);
    return false;
  }
}

async function fetchSelectedOrbitPath(version, signal) {
  const noradId = state.selectedNoradId;
  const sat = catalogPanel.getSatellite(noradId);
  const accent = getCategoryStyle(sat?.category).color;
  const isSlowOrbit = sat?.orbit_regime === "GEO" || sat?.orbit_regime === "GSO" || sat?.orbit_regime === "MEO";

  try {
    const data = await api.getOrbitPath(
      noradId,
      { includePastMinutes: isSlowOrbit ? 60 : 15 },
      signal
    );
    if (version !== state.selectionVersion || state.isDestroyed) return false;
    state.globe?.setOrbitPath(data, accent);
    telemetryPanel.renderGroundTrack(data);
    state.lastOrbitPathFetchMs = Date.now();
    return true;
  } catch (error) {
    if (isAbortError(error) || version !== state.selectionVersion) return false;
    console.warn(`VOYAGER: Orbit path unavailable for NORAD ${noradId}.`, error.message);
    return false;
  }
}

const fleetTask = createSingleFlight(async () => {
  if (!state.showFleet || !state.isBackendOnline || !state.hasLoadedCatalog) return false;
  try {
    const data = await api.getBatchPositions({}, state.appAbort.signal);
    const positions = Array.isArray(data?.positions) ? data.positions : [];
    const errorCount = Number(data?.error_count || 0);

    let updated = 0;
    for (const raw of positions) {
      try {
        const parsed = validatePositionPayload(raw);
        if (parsed.noradId === null) continue;
        state.fleetPositions.set(parsed.noradId, parsed);
        updated += 1;

        if (parsed.noradId === state.selectedNoradId && state.hasValidSelectedPosition) {
          continue;
        }

        const sat = catalogPanel.getSatellite(parsed.noradId);
        state.globe?.upsertSatellitePosition({
          noradId: parsed.noradId,
          label: sat?.short_name || parsed.satellite,
          category: sat?.category || parsed.category || "",
          orbitRegime: sat?.orbit_regime || "LEO",
          latitude: parsed.latitude,
          longitude: parsed.longitude,
          altitudeKm: parsed.altitudeKm,
          timeUtc: parsed.timeUtc,
          timestampMs: parsed.timestampMs,
          appendTrail: false
        });
      } catch {
        // Ignore individual malformed entries.
      }
    }

    state.consecutiveFleetFailures = errorCount > 0 && updated === 0 ? state.consecutiveFleetFailures + 1 : 0;
    state.fleetRetryAfterMs = 0;

    if (ui.footerFleetStatus) {
      const total = catalogPanel.getAll().length || updated;
      ui.footerFleetStatus.textContent =
        errorCount > 0
          ? `${updated}/${total} tracked (${errorCount} unavailable)`
          : `${updated}/${total} tracked`;
    }
    return updated > 0;
  } catch (error) {
    if (isAbortError(error)) return false;
    state.consecutiveFleetFailures += 1;
    state.fleetRetryAfterMs =
      error instanceof ApiError && error.retryAfterSeconds !== null
        ? error.retryAfterSeconds * 1000
        : 0;
    if (state.consecutiveFleetFailures === 1) {
      console.warn("VOYAGER: Fleet batch update failed.", error.message);
    }
    if (ui.footerFleetStatus) ui.footerFleetStatus.textContent = "Fleet update paused";
    return false;
  }
});

// ==========================================
// SATELLITE SELECTION
// ==========================================

async function selectSatellite(noradId, { flyTo = true } = {}) {
  if (state.isDestroyed) return;

  if (state.selectionAbort) {
    state.selectionAbort.abort();
  }
  state.selectionAbort = new AbortController();
  state.selectionVersion += 1;
  const version = state.selectionVersion;
  const signal = state.selectionAbort.signal;

  clearTimer("position");
  state.selectedNoradId = noradId;
  state.hasValidSelectedPosition = false;
  state.consecutivePositionFailures = 0;
  state.positionRetryAfterMs = 0;
  state.lastOrbitalFetchMs = 0;
  state.lastOrbitPathFetchMs = 0;
  state.pendingFocusOnFix = Boolean(flyTo);

  const sat = catalogPanel.setSelected(noradId);
  const style = getCategoryStyle(sat?.category);
  const orbitRegime = sat?.orbit_regime || "LEO";
  if (sat?.recommended_update_interval_seconds) {
    state.positionIntervalMs = Math.max(sat.recommended_update_interval_seconds, 1) * 1000;
  }

  updateHeaderTarget(sat, noradId);
  telemetryPanel.setAccentColor(style.color);
  telemetryPanel.resetForSelection(sat?.name || `NORAD ${noradId}`);

  state.globe?.setSelectedSatellite(noradId, {
    category: sat?.category || "",
    orbitRegime
  });

  // Immediately show a cached fleet position (if recent) while fetching full orbital state.
  const cached = state.fleetPositions.get(noradId);
  if (cached) {
    applySelectedPosition(cached, { appendTrail: false });
  }

  if (!state.isBackendOnline) {
    telemetryPanel.setStatus("offline", "OFFLINE");
    telemetryPanel.setFeedback("Backend API is unreachable.", { tone: "error", showRetry: true });
    return;
  }

  setGlobeLoading(true, `Loading ${sat?.short_name || `NORAD ${noradId}`}…`);
  await Promise.allSettled([
    fetchSelectedPosition(version, signal),
    fetchSelectedOrbitalData(version, signal),
    fetchSelectedOrbitPath(version, signal)
  ]);

  if (version === state.selectionVersion && !state.isDestroyed) {
    setGlobeLoading(false);
    schedulePositionPoll();
  }
}

// ==========================================
// NON-OVERLAPPING SCHEDULERS
// ==========================================

function schedulePositionPoll() {
  clearTimer("position");
  if (state.isDestroyed || isPageHidden() || !state.isBackendOnline) return;

  const backoff = computeBackoffDelay(
    state.positionIntervalMs,
    state.consecutivePositionFailures,
    60_000
  );
  const delay = Math.min(Math.max(backoff, state.positionRetryAfterMs), 120_000);
  const version = state.selectionVersion;
  const signal = state.selectionAbort?.signal || state.appAbort.signal;

  state.timers.position = setTimeout(async () => {
    state.timers.position = null;
    if (
      state.isDestroyed ||
      isPageHidden() ||
      !state.isBackendOnline ||
      version !== state.selectionVersion
    ) {
      return;
    }

    await fetchSelectedPosition(version, signal);

    if (version !== state.selectionVersion || state.isDestroyed || !state.isBackendOnline) return;

    const now = Date.now();
    if (now - state.lastOrbitalFetchMs >= config.orbitalRefreshMs) {
      await fetchSelectedOrbitalData(version, signal);
    }
    if (now - state.lastOrbitPathFetchMs >= config.orbitPathRefreshMs) {
      await fetchSelectedOrbitPath(version, signal);
    }

    if (version === state.selectionVersion) {
      schedulePositionPoll();
    }
  }, delay);
}

function scheduleFleetPoll() {
  clearTimer("fleet");
  if (state.isDestroyed || isPageHidden() || !state.isBackendOnline || !state.showFleet) return;

  const backoff = computeBackoffDelay(config.fleetRefreshMs, state.consecutiveFleetFailures, 120_000);
  const delay = Math.min(Math.max(backoff, state.fleetRetryAfterMs), 120_000);

  state.timers.fleet = setTimeout(async () => {
    state.timers.fleet = null;
    if (state.isDestroyed || isPageHidden() || !state.isBackendOnline || !state.showFleet) return;
    await fleetTask.run();
    scheduleFleetPoll();
  }, delay);
}

function scheduleHealthPoll() {
  clearTimer("health");
  if (state.isDestroyed || isPageHidden()) return;

  const delay = state.isBackendOnline
    ? config.healthRefreshMs
    : computeBackoffDelay(5000, state.consecutiveHealthFailures, 60_000);

  state.timers.health = setTimeout(async () => {
    state.timers.health = null;
    if (state.isDestroyed || isPageHidden()) return;
    const { recovered } = await healthTask.run();
    if (recovered && !state.isDestroyed) {
      await resumeAfterRecovery();
    }
    scheduleHealthPoll();
  }, delay);
}

async function resumeAfterRecovery() {
  if (!state.hasLoadedCatalog) {
    await catalogTask.run();
  }
  if (!state.isDestroyed) {
    await selectSatellite(state.selectedNoradId, { flyTo: !state.hasValidSelectedPosition });
    if (state.showFleet) {
      void fleetTask.run().finally(scheduleFleetPoll);
    }
  }
}

async function triggerImmediateSync() {
  if (state.isDestroyed) return;
  clearTimer("position");
  clearTimer("fleet");
  clearTimer("health");
  state.positionRetryAfterMs = 0;
  state.fleetRetryAfterMs = 0;

  if (!state.isBackendOnline) {
    setBackendStatus("connecting", "CONNECTING");
    telemetryPanel.setStatus("connecting", "SYNCING");
  }

  if (!config.isApiConfigured) {
    setBackendStatus("offline", "UNCONFIGURED");
    telemetryPanel.setStatus("offline", "UNCONFIGURED");
    telemetryPanel.setFeedback(
      "Backend API URL is not configured for this production build. Set VITE_API_BASE_URL to your HTTPS backend.",
      { tone: "error", showRetry: false }
    );
    catalogPanel.setError("Backend API URL is not configured (VITE_API_BASE_URL missing).");
    if (ui.footerFleetStatus) ui.footerFleetStatus.textContent = "API unconfigured";
    console.error("VOYAGER: VITE_API_BASE_URL is required in production builds.");
    return;
  }

  if (config.isMixedContent) {
    console.warn("VOYAGER: VITE_API_BASE_URL uses http:// on an https:// page and may be blocked by browser mixed-content policies.");
  }

  const { healthy } = await healthTask.run();
  if (healthy && !state.isDestroyed) {
    await resumeAfterRecovery();
  }
  scheduleHealthPoll();
}

function handleVisibilityChange() {
  if (state.isDestroyed) return;
  if (isPageHidden()) {
    clearTimer("position");
    clearTimer("fleet");
    clearTimer("health");
    state.globe?.setPaused(true);
    return;
  }
  updateUTCClock();
  state.globe?.setPaused(false);
  void triggerImmediateSync();
}

// ==========================================
// CONTROLS & LIFECYCLE
// ==========================================

function bindControls() {
  const bind = (target, event, handler) => {
    if (!target) return;
    target.addEventListener(event, handler);
    state.cleanups.push(() => target.removeEventListener(event, handler));
  };

  bind(ui.btnToggleLeft, "click", () => toggleDesktopPanel(ui.panelCatalog, ui.btnToggleLeft));
  bind(ui.btnToggleRight, "click", () => toggleDesktopPanel(ui.panelTelemetry, ui.btnToggleRight));

  bind(ui.tabTelemetry, "click", () => setMobileTab("telemetry"));
  bind(ui.tabCatalog, "click", () => setMobileTab("catalog"));

  bind(ui.btnTrackSat, "click", () => {
    if (!state.globe?.hasSelectedEntity()) {
      telemetryPanel.setFeedback("Waiting for a valid propagated position before tracking.", {
        tone: "muted",
        showRetry: !state.isBackendOnline
      });
      return;
    }
    state.globe.setTracking(!state.isTracking);
  });

  bind(ui.btnToggleOrbit, "click", () => {
    state.showOrbit = !state.showOrbit;
    syncToggleButton(ui.btnToggleOrbit, state.showOrbit);
    state.globe?.setOrbitVisible(state.showOrbit);
  });

  bind(ui.btnToggleGround, "click", () => {
    state.showGroundTrack = !state.showGroundTrack;
    syncToggleButton(ui.btnToggleGround, state.showGroundTrack);
    state.globe?.setGroundTrackVisible(state.showGroundTrack);
    telemetryPanel.setGroundTrackVisible(state.showGroundTrack);
  });

  bind(ui.btnToggleFleet, "click", () => {
    state.showFleet = !state.showFleet;
    syncToggleButton(ui.btnToggleFleet, state.showFleet);
    state.globe?.setAllSatellitesVisible(state.showFleet);
    if (state.showFleet && state.isBackendOnline) {
      void fleetTask.run().finally(scheduleFleetPoll);
    } else {
      clearTimer("fleet");
      if (ui.footerFleetStatus) {
        ui.footerFleetStatus.textContent = "Fleet hidden";
      }
    }
  });

  bind(ui.btnToggleLabels, "click", () => {
    state.showLabels = !state.showLabels;
    syncToggleButton(ui.btnToggleLabels, state.showLabels);
    state.globe?.setLabelsVisible(state.showLabels);
  });

  bind(ui.btnResetView, "click", () => {
    state.globe?.resetView();
  });

  document.querySelectorAll("[data-imagery-mode]").forEach((btn) => {
    bind(btn, "click", () => {
      const modeId = btn.dataset.imageryMode;
      if (modeId && modeId !== state.imageryModeId) {
        setImageryUi(modeId);
      }
    });
  });

  bind(document, "keydown", (event) => {
    const targetTag = event.target?.tagName;
    const isInput = targetTag === "INPUT" || targetTag === "TEXTAREA" || targetTag === "SELECT";
    if (event.key === "/" && !isInput && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      if (window.innerWidth < 768) setMobileTab("catalog");
      if (ui.panelCatalog?.dataset.collapsed === "true") {
        toggleDesktopPanel(ui.panelCatalog, ui.btnToggleLeft);
      }
      catalogPanel.focusSearch();
    } else if (event.key === "Escape" && !isInput && state.isTracking) {
      state.globe?.setTracking(false);
    }
  });

  bind(document, "visibilitychange", handleVisibilityChange);
  bind(window, "pagehide", destroyVoyager);
}

function setGlobeControlsEnabled(enabled) {
  [
    ui.btnTrackSat,
    ui.btnToggleOrbit,
    ui.btnToggleFleet,
    ui.btnToggleLabels,
    ui.btnResetView,
    ...document.querySelectorAll("[data-imagery-mode]")
  ].forEach((btn) => {
    if (btn) btn.disabled = !enabled;
  });
}

function destroyVoyager() {
  if (state.isDestroyed) return;
  state.isDestroyed = true;

  if (state.timers.clock !== null) {
    clearInterval(state.timers.clock);
    state.timers.clock = null;
  }
  clearTimer("position");
  clearTimer("fleet");
  clearTimer("health");

  state.selectionAbort?.abort();
  state.appAbort.abort();

  while (state.cleanups.length > 0) {
    try {
      state.cleanups.pop()?.();
    } catch {
      // Ignore cleanup errors.
    }
  }

  catalogPanel.destroy();
  telemetryPanel.destroy();
  state.globe?.destroy();
  state.globe = null;
}

async function startVoyager() {
  if (state.isStarted || state.isDestroyed) return;
  state.isStarted = true;

  updateUTCClock();
  state.timers.clock = setInterval(updateUTCClock, 1000);
  setBackendStatus("connecting", "CONNECTING");
  setTrackingUi(false);
  bindControls();

  try {
    state.globe = new CesiumGlobe(ui.cesiumContainer, {
      initialImageryMode: state.imageryModeId,
      maxTrailPoints: config.maxTrailPoints,
      onSelectSatellite: (noradId) => {
        void selectSatellite(noradId, { flyTo: true });
      },
      onTrackingChange: (active) => {
        setTrackingUi(active);
      },
      onNotice: showGlobeNotice,
      onClearNotice: hideGlobeNotice
    });
    setGlobeControlsEnabled(true);
    setImageryUi(state.imageryModeId);
    console.info("VOYAGER: CesiumJS 3D Earth initialized.");
  } catch (error) {
    state.hasGlobeInitError = true;
    setGlobeControlsEnabled(false);
    console.error("VOYAGER: CesiumJS initialization failed.", error);
    if (ui.globeError) {
      ui.globeError.textContent =
        "The 3D globe could not be initialized. Check WebGL support or browser console. Propagated telemetry remains available.";
      ui.globeError.hidden = false;
    }
  }

  if (!config.isApiConfigured) {
    setBackendStatus("offline", "UNCONFIGURED");
    telemetryPanel.setStatus("offline", "UNCONFIGURED");
    telemetryPanel.setFeedback(
      "Backend API URL is not configured for this production build. Set VITE_API_BASE_URL to your HTTPS backend.",
      { tone: "error", showRetry: false }
    );
    catalogPanel.setError("Backend API URL is not configured (VITE_API_BASE_URL missing).");
    if (ui.footerFleetStatus) ui.footerFleetStatus.textContent = "API unconfigured";
    console.error("VOYAGER: VITE_API_BASE_URL is required in production builds.");
    return;
  }

  if (config.isMixedContent) {
    console.warn("VOYAGER: VITE_API_BASE_URL uses http:// on an https:// page and may be blocked by browser mixed-content policies.");
  }

  const { healthy } = await healthTask.run();
  if (healthy && !state.isDestroyed) {
    await catalogTask.run();
    if (!state.isDestroyed) {
      await selectSatellite(state.selectedNoradId, { flyTo: false });
      if (state.showFleet && !state.isDestroyed) {
        void fleetTask.run().finally(scheduleFleetPoll);
      }
    }
  }

  if (!state.isDestroyed) {
    scheduleHealthPoll();
    console.info("VOYAGER SAT TRACKER: terminal initialized.");
  }
}

if (import.meta.hot) {
  import.meta.hot.dispose(destroyVoyager);
}

void startVoyager();
