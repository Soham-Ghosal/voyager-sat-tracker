import * as Cesium from "cesium";
import "./style.css";
import { ApiError, createSingleFlight, fetchJSON } from "./api.js";
import {
  DEFAULT_API_BASE_URL,
  computeBackoffDelay,
  formatDegrees,
  formatEpoch,
  formatLaunchDate,
  formatOrbitClass,
  formatOrbitalPeriod,
  isDuplicateSample,
  normalizeApiBaseUrl,
  parseNumber,
  parsePositiveInt,
  shouldResetTrail,
  validatePositionPayload
} from "./telemetry.js";

// ==========================================
// VOYAGER SAT TRACKER — FRONTEND APPLICATION
// Stitch dashboard + CesiumJS + FastAPI
// ==========================================

const env = import.meta.env || {};
const API_BASE_URL = normalizeApiBaseUrl(env.VITE_API_BASE_URL, DEFAULT_API_BASE_URL);
const POSITION_REFRESH_MS = parsePositiveInt(env.VITE_POSITION_REFRESH_MS, 5000, 1000);
const HEALTH_REFRESH_MS = parsePositiveInt(env.VITE_HEALTH_REFRESH_MS, 15000, 3000);
const ORBITAL_REFRESH_MS = parsePositiveInt(env.VITE_ORBITAL_REFRESH_MS, 600_000, 30_000);
const REQUEST_TIMEOUT_MS = parsePositiveInt(env.VITE_REQUEST_TIMEOUT_MS, 8000, 1000);

const MAX_TRAIL_POINTS = 120;
const LIGHTING_SYNC_INTERVAL_MS = 60_000;
const INITIAL_CAMERA_DESTINATION = Cesium.Cartesian3.fromDegrees(0, 0, 20_000_000);
const TRACKED_VIEW_OFFSET = new Cesium.Cartesian3(0, -3_500_000, 5_500_000);

const STATUS_COLORS = {
  online: "#34D399",
  connecting: "#FBBF24",
  degraded: "#FBBF24",
  offline: "#F87171"
};

const getElement = (id) => document.getElementById(id);

const ui = {
  backendStatusDot: getElement("backend-status-dot"),
  backendStatusLabel: getElement("backend-status-label"),
  telemetryStatusDot: getElement("telemetry-status-dot"),
  telemetryStatusLabel: getElement("telemetry-status-label"),
  utcClock: getElement("utc-clock"),
  missionStatusDot: getElement("mission-status-dot"),
  missionStatusText: getElement("mission-status-text"),
  missionStatus: getElement("mission-status-label"),
  noradId: getElement("norad-id"),
  orbitClass: getElement("orbit-class"),
  operatorName: getElement("operator-name"),
  launchDate: getElement("launch-date"),
  objectId: getElement("object-id"),
  altitude: getElement("altitude-value"),
  latitude: getElement("latitude-value"),
  longitude: getElement("longitude-value"),
  inclination: getElement("inclination-value"),
  period: getElement("period-value"),
  eccentricity: getElement("eccentricity-value"),
  raan: getElement("raan-value"),
  meanAnomaly: getElement("mean-anomaly-value"),
  calculationTime: getElement("calc-timestamp"),
  trackingMessage: getElement("tracking-message"),
  retryButton: getElement("btn-retry-connection"),
  orbitalEpoch: getElement("tle-epoch"),
  trackButton: getElement("btn-track-iss"),
  trackButtonLabel: getElement("track-button-label"),
  trailButton: getElement("btn-orbit-trail"),
  resetButton: getElement("btn-reset-view"),
  globeError: getElement("globe-error"),
  globeNotice: getElement("globe-notice")
};

// ==========================================
// APPLICATION STATE
// ==========================================

const state = {
  viewer: null,
  issEntity: null,
  issPositionProperty: null,
  trailCollection: null,
  trailPolyline: null,
  trailPositions: [],
  lastTrailSample: null,
  lastLightingSyncMs: 0,
  isTrackingISS: false,
  isTrailVisible: true,
  hasGlobeInitError: false,
  isBackendOnline: false,
  hasLoadedMetadata: false,
  hasLoadedOrbitalData: false,
  lastOrbitalFetchMs: 0,
  hasValidPosition: false,
  consecutivePositionFailures: 0,
  consecutiveHealthFailures: 0,
  positionRetryAfterMs: 0,
  hasLoggedFirstPosition: false,
  hasLoggedTileWarning: false,
  hadTileErrorInBatch: false,
  lastBackendState: null,
  isStarted: false,
  isDestroyed: false,
  abortController: new AbortController(),
  timers: {
    clock: null,
    position: null,
    health: null
  },
  resizeObserver: null,
  resizeRafId: null,
  cleanups: []
};

// ==========================================
// UI HELPERS
// ==========================================

function setText(element, value, fallback = "---") {
  if (!element) return;
  element.textContent =
    value === null || value === undefined || value === "" ? fallback : String(value);
}

function prefersReducedMotion() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function setStatusIndicator(dot, label, tone, text, withGlow = false) {
  const color = STATUS_COLORS[tone] || STATUS_COLORS.connecting;
  if (dot) {
    dot.style.backgroundColor = color;
    dot.style.boxShadow = withGlow ? `0 0 9px ${color}` : "";
  }
  if (label) {
    label.textContent = text;
    label.style.color = color;
  }
}

function setBackendStatus(tone, message) {
  setStatusIndicator(ui.backendStatusDot, ui.backendStatusLabel, tone, message, true);
}

function setTelemetryStatus(tone, message) {
  setStatusIndicator(ui.telemetryStatusDot, ui.telemetryStatusLabel, tone, message, false);
}

function setTrackingFeedback(message, { showRetry = false, tone = "muted" } = {}) {
  setText(ui.trackingMessage, message, "");
  if (ui.trackingMessage) {
    if (tone === "error") {
      ui.trackingMessage.style.color = "#FCA5A5";
    } else if (tone === "warn") {
      ui.trackingMessage.style.color = "#FCD34D";
    } else {
      ui.trackingMessage.style.color = "";
    }
  }
  if (ui.retryButton) {
    ui.retryButton.hidden = !showRetry;
  }
}

function showGlobeError(message) {
  if (!ui.globeError) return;
  ui.globeError.textContent = message;
  ui.globeError.hidden = false;
}

function showGlobeNotice(message) {
  if (!ui.globeNotice || state.hasGlobeInitError) return;
  ui.globeNotice.textContent = message;
  ui.globeNotice.hidden = false;
}

function hideGlobeNotice() {
  if (ui.globeNotice) {
    ui.globeNotice.hidden = true;
  }
}

function setGlobeControlsEnabled(enabled) {
  if (ui.trackButton) ui.trackButton.disabled = !enabled;
  if (ui.trailButton) ui.trailButton.disabled = !enabled;
  if (ui.resetButton) ui.resetButton.disabled = !enabled;
}

function setTrackingButtonState(active) {
  state.isTrackingISS = active;
  if (!ui.trackButton) return;
  ui.trackButton.setAttribute("aria-pressed", String(active));
  ui.trackButton.dataset.active = String(active);
  setText(ui.trackButtonLabel, active ? "STOP TRACKING" : "TRACK ISS");
}

function setTrailButtonState(visible) {
  state.isTrailVisible = visible;
  if (!ui.trailButton) return;
  ui.trailButton.setAttribute("aria-pressed", String(visible));
  ui.trailButton.dataset.active = String(visible);
}

// ==========================================
// UTC CLOCK
// ==========================================

function updateUTCClock() {
  if (!ui.utcClock) return;
  const now = new Date();
  ui.utcClock.textContent = now.toISOString().slice(11, 19);
  ui.utcClock.dateTime = now.toISOString();
}

// ==========================================
// CESIUM VIEWER INITIALIZATION
// ==========================================

function hasActiveViewer() {
  return Boolean(state.viewer && !state.viewer.isDestroyed());
}

function requestSceneRender() {
  if (hasActiveViewer()) {
    state.viewer.scene.requestRender();
  }
}

function syncSunLighting(force = false) {
  if (!hasActiveViewer()) return;
  const nowMs = Date.now();
  if (!force && nowMs - state.lastLightingSyncMs < LIGHTING_SYNC_INTERVAL_MS) {
    return;
  }
  state.viewer.clock.currentTime = Cesium.JulianDate.now();
  state.lastLightingSyncMs = nowMs;
  requestSceneRender();
}

function initializeCesium() {
  const container = getElement("cesiumContainer");
  if (!container) {
    throw new Error('The Cesium container "cesiumContainer" was not found in index.html.');
  }

  // Attribution for OpenStreetMap and CesiumJS is rendered visibly in the footer.
  const creditContainer = document.createElement("div");

  const viewer = new Cesium.Viewer(container, {
    baseLayer: false,
    terrainProvider: new Cesium.EllipsoidTerrainProvider(),
    creditContainer,
    animation: false,
    timeline: false,
    geocoder: false,
    homeButton: false,
    sceneModePicker: false,
    navigationHelpButton: false,
    baseLayerPicker: false,
    fullscreenButton: false,
    infoBox: false,
    selectionIndicator: false,
    scene3DOnly: true,
    shouldAnimate: false,
    requestRenderMode: true,
    maximumRenderTimeChange: Infinity
  });

  state.viewer = viewer;

  const imageryProvider = new Cesium.UrlTemplateImageryProvider({
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    minimumLevel: 0,
    maximumLevel: 16,
    credit: "© OpenStreetMap contributors"
  });

  const removeImageryErrorListener = imageryProvider.errorEvent.addEventListener(() => {
    state.hadTileErrorInBatch = true;
    if (!state.hasLoggedTileWarning) {
      state.hasLoggedTileWarning = true;
      console.warn("VOYAGER: OpenStreetMap map tiles could not be loaded.");
    }
    showGlobeNotice("Map imagery tiles are temporarily unavailable. Showing 3D globe ellipsoid.");
  });
  state.cleanups.push(removeImageryErrorListener);

  let wasLoadingTiles = false;
  const removeTileProgressListener = viewer.scene.globe.tileLoadProgressEvent.addEventListener(
    (remaining) => {
      if (remaining > 0) {
        if (!wasLoadingTiles) {
          wasLoadingTiles = true;
          state.hadTileErrorInBatch = false;
        }
        return;
      }
      if (wasLoadingTiles && !state.hadTileErrorInBatch && state.hasLoggedTileWarning) {
        state.hasLoggedTileWarning = false;
        hideGlobeNotice();
      }
      wasLoadingTiles = false;
      requestSceneRender();
    }
  );
  state.cleanups.push(removeTileProgressListener);

  viewer.imageryLayers.addImageryProvider(imageryProvider);
  viewer.scene.globe.enableLighting = true;
  viewer.scene.globe.showGroundAtmosphere = true;
  viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString("#091323");
  viewer.scene.backgroundColor = Cesium.Color.fromCssColorString("#03050B");

  const controller = viewer.scene.screenSpaceCameraController;
  controller.minimumZoomDistance = 200_000;
  controller.maximumZoomDistance = 60_000_000;
  controller.enableCollisionDetection = true;

  syncSunLighting(true);

  viewer.camera.flyTo({
    destination: INITIAL_CAMERA_DESTINATION,
    duration: prefersReducedMotion() ? 0 : 2.5
  });

  const removeTrackedListener = viewer.trackedEntityChanged.addEventListener((entity) => {
    const trackingNow = Boolean(entity && state.issEntity && entity === state.issEntity);
    if (trackingNow !== state.isTrackingISS) {
      setTrackingButtonState(trackingNow);
    }
    requestSceneRender();
  });
  state.cleanups.push(removeTrackedListener);

  const canvas = viewer.scene.canvas;
  const onContextLost = (event) => {
    event.preventDefault();
    console.warn("VOYAGER: WebGL context lost.");
    showGlobeNotice("3D graphics context was interrupted. Waiting for browser recovery...");
  };
  const onContextRestored = () => {
    console.info("VOYAGER: WebGL context restored.");
    hideGlobeNotice();
    requestSceneRender();
  };
  canvas.addEventListener("webglcontextlost", onContextLost, false);
  canvas.addEventListener("webglcontextrestored", onContextRestored, false);
  state.cleanups.push(() => {
    canvas.removeEventListener("webglcontextlost", onContextLost, false);
    canvas.removeEventListener("webglcontextrestored", onContextRestored, false);
  });

  if (typeof ResizeObserver !== "undefined") {
    state.resizeObserver = new ResizeObserver(() => {
      if (state.resizeRafId !== null) return;
      state.resizeRafId = requestAnimationFrame(() => {
        state.resizeRafId = null;
        if (hasActiveViewer()) {
          state.viewer.resize();
          requestSceneRender();
        }
      });
    });
    state.resizeObserver.observe(container);
  }

  console.info("VOYAGER: Cesium viewer initialized.");
}

// ==========================================
// ISS MARKER AND RECENT MOVEMENT TRAIL
// ==========================================

function updateISSMarker(position, satelliteName) {
  if (!hasActiveViewer()) return;

  const labelText = satelliteName || "ISS (ZARYA)";

  if (!state.issEntity) {
    state.issPositionProperty = new Cesium.ConstantPositionProperty(position);
    state.issEntity = state.viewer.entities.add({
      name: labelText,
      position: state.issPositionProperty,
      viewFrom: new Cesium.ConstantProperty(TRACKED_VIEW_OFFSET),
      point: {
        pixelSize: 12,
        color: Cesium.Color.LIME,
        outlineColor: Cesium.Color.BLACK,
        outlineWidth: 2,
        disableDepthTestDistance: Number.POSITIVE_INFINITY
      },
      label: {
        text: labelText,
        font: '600 13px "Archivo", sans-serif',
        fillColor: Cesium.Color.WHITE,
        outlineColor: Cesium.Color.BLACK,
        outlineWidth: 2,
        style: Cesium.LabelStyle.FILL_AND_OUTLINE,
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        pixelOffset: new Cesium.Cartesian2(0, -14),
        disableDepthTestDistance: Number.POSITIVE_INFINITY
      }
    });
  } else {
    state.issPositionProperty.setValue(position);
    if (state.issEntity.name !== labelText) {
      state.issEntity.name = labelText;
      if (state.issEntity.label) {
        state.issEntity.label.text = labelText;
      }
    }
  }
}

function updateISSTrail(sample) {
  if (!hasActiveViewer()) return;

  if (isDuplicateSample(state.lastTrailSample, sample)) {
    return;
  }

  if (shouldResetTrail(state.lastTrailSample, sample)) {
    state.trailPositions.length = 0;
  }

  state.trailPositions.push(Cesium.Cartesian3.clone(sample.position));
  if (state.trailPositions.length > MAX_TRAIL_POINTS) {
    state.trailPositions.shift();
  }
  state.lastTrailSample = sample;

  if (state.trailPositions.length < 2) {
    if (state.trailPolyline) {
      state.trailPolyline.show = false;
    }
    return;
  }

  if (!state.trailCollection) {
    state.trailCollection = state.viewer.scene.primitives.add(new Cesium.PolylineCollection());
    state.trailPolyline = state.trailCollection.add({
      positions: state.trailPositions.slice(),
      width: 2.5,
      show: state.isTrailVisible,
      material: Cesium.Material.fromType("PolylineGlow", {
        glowPower: 0.12,
        color: Cesium.Color.CYAN
      })
    });
  } else {
    state.trailPolyline.positions = state.trailPositions.slice();
    state.trailPolyline.show = state.isTrailVisible;
  }
}

// ==========================================
// API REQUESTS (SINGLE-FLIGHT GUARDED)
// ==========================================

function requestApi(endpoint) {
  return fetchJSON(API_BASE_URL, endpoint, {
    timeoutMs: REQUEST_TIMEOUT_MS,
    signal: state.abortController.signal
  });
}

function isAbortError(error) {
  return state.isDestroyed || (error instanceof ApiError && error.isAbort);
}

const healthTask = createSingleFlight(async () => {
  try {
    const health = await requestApi("/health");
    const healthy = health?.status?.toLowerCase() === "healthy";
    const wasOffline = !state.isBackendOnline && state.lastBackendState === "offline";

    state.isBackendOnline = healthy;
    state.consecutiveHealthFailures = 0;

    if (state.lastBackendState !== (healthy ? "online" : "connecting")) {
      if (healthy) {
        console.info("VOYAGER: Backend API is online.");
      } else {
        console.warn("VOYAGER: Backend health check returned unexpected status.", health?.status);
      }
      state.lastBackendState = healthy ? "online" : "connecting";
    }

    setBackendStatus(healthy ? "online" : "connecting", healthy ? "API ONLINE" : "API CHECK");

    if (healthy && wasOffline) {
      state.consecutivePositionFailures = 0;
      state.positionRetryAfterMs = 0;
    }

    return { healthy, recovered: healthy && wasOffline };
  } catch (error) {
    if (isAbortError(error)) return { healthy: false, recovered: false };

    state.isBackendOnline = false;
    state.consecutiveHealthFailures += 1;

    if (state.lastBackendState !== "offline") {
      console.error("VOYAGER: Backend health check failed.", error.message);
      state.lastBackendState = "offline";
    }

    setBackendStatus("offline", "API OFFLINE");
    setTelemetryStatus("offline", "OFFLINE");
    setTrackingFeedback(
      state.hasValidPosition
        ? "Backend API is unreachable. Displaying the last successfully calculated position."
        : "Backend API is unreachable. Start the FastAPI server or check your connection.",
      { showRetry: true, tone: "error" }
    );
    return { healthy: false, recovered: false };
  }
});

const metadataTask = createSingleFlight(async () => {
  try {
    const data = await requestApi("/satellite/iss/metadata");
    if (!data || typeof data !== "object") {
      throw new Error("Mission metadata response is invalid.");
    }

    setText(ui.noradId, data.norad_id);
    setText(ui.orbitClass, formatOrbitClass(data.orbit_type));
    setText(ui.operatorName, data.operator);
    setText(ui.launchDate, formatLaunchDate(data.launch_date));
    setText(ui.objectId, data.cospar_id);

    if (typeof data.status === "string" && data.status.trim()) {
      const normalizedStatus = data.status.trim().toUpperCase();
      setText(ui.missionStatusText, normalizedStatus, "ACTIVE");
      const isActive = normalizedStatus === "ACTIVE";
      if (ui.missionStatusDot) {
        ui.missionStatusDot.style.backgroundColor = isActive ? "" : "#FBBF24";
      }
      if (ui.missionStatus) {
        ui.missionStatus.style.color = isActive ? "" : "#FCD34D";
      }
    }

    state.hasLoadedMetadata = true;
    console.info("VOYAGER: ISS mission metadata loaded.");
    return true;
  } catch (error) {
    if (isAbortError(error)) return false;
    console.error("VOYAGER: Could not load mission metadata.", error.message);
    if (!state.hasValidPosition) {
      setTrackingFeedback("Mission metadata is temporarily unavailable.", {
        showRetry: true,
        tone: "warn"
      });
    }
    return false;
  }
});

const orbitalDataTask = createSingleFlight(async () => {
  try {
    const data = await requestApi("/satellite/iss/orbital-data");
    if (!data || typeof data !== "object") {
      throw new Error("Orbital elements response is invalid.");
    }

    const inclination = parseNumber(data.inclination);
    const eccentricity = parseNumber(data.eccentricity);
    const raan = parseNumber(data.raan);
    const meanAnomaly = parseNumber(data.mean_anomaly);

    setText(ui.inclination, inclination === null ? null : `${inclination.toFixed(2)}°`);
    setText(ui.period, formatOrbitalPeriod(data.mean_motion));
    setText(ui.eccentricity, eccentricity === null ? null : eccentricity.toFixed(6));
    setText(ui.raan, raan === null ? null : `${raan.toFixed(2)}°`);
    setText(ui.meanAnomaly, meanAnomaly === null ? null : `${meanAnomaly.toFixed(2)}°`);
    setText(ui.orbitalEpoch, formatEpoch(data.epoch));

    state.hasLoadedOrbitalData = true;
    state.lastOrbitalFetchMs = Date.now();
    console.info("VOYAGER: ISS orbital elements loaded.");
    return true;
  } catch (error) {
    if (isAbortError(error)) return false;
    console.error("VOYAGER: Could not load orbital elements.", error.message);
    if (!state.hasValidPosition && state.isBackendOnline) {
      setTrackingFeedback(
        "Orbital elements are temporarily unavailable from CelesTrak. Retrying automatically.",
        { showRetry: true, tone: "warn" }
      );
    }
    return false;
  }
});

function updatePositionReadout(parsed) {
  setText(ui.altitude, parsed.altitudeKm.toFixed(1));
  setText(ui.latitude, formatDegrees(parsed.latitude, "N", "S"));
  setText(ui.longitude, formatDegrees(parsed.longitude, "E", "W"));
  setText(ui.calculationTime, formatEpoch(parsed.timeUtc));
  if (ui.calculationTime && parsed.timeUtc) {
    ui.calculationTime.dateTime = parsed.timeUtc;
  }

  if (parsed.isStale) {
    setTelemetryStatus("degraded", "CACHED");
    setTrackingFeedback(
      parsed.warning ||
        "CelesTrak is temporarily unavailable. Propagating from previously fetched orbital elements.",
      { showRetry: false, tone: "warn" }
    );
  } else {
    setTelemetryStatus("online", "LIVE");
    setTrackingFeedback(
      "Position calculated from the latest available CelesTrak GP orbital elements.",
      { showRetry: false, tone: "muted" }
    );
  }
}

const positionTask = createSingleFlight(async () => {
  try {
    const raw = await requestApi("/satellite/iss");
    const parsed = validatePositionPayload(raw);

    state.isBackendOnline = true;
    state.consecutivePositionFailures = 0;
    state.positionRetryAfterMs = 0;
    state.hasValidPosition = true;
    setBackendStatus("online", "API ONLINE");
    state.lastBackendState = "online";

    // Always update numeric telemetry even if WebGL/Cesium failed to initialize.
    updatePositionReadout(parsed);

    if (hasActiveViewer()) {
      const position = Cesium.Cartesian3.fromDegrees(
        parsed.longitude,
        parsed.latitude,
        parsed.altitudeKm * 1000
      );
      updateISSMarker(position, parsed.satellite);
      updateISSTrail({
        position,
        timeUtc: parsed.timeUtc,
        timestampMs: parsed.timestampMs
      });
      syncSunLighting(false);
      requestSceneRender();
    }

    if (!state.hasLoggedFirstPosition) {
      state.hasLoggedFirstPosition = true;
      console.info("VOYAGER: First ISS position received.", {
        latitude: parsed.latitude,
        longitude: parsed.longitude,
        altitude_km: parsed.altitudeKm,
        time_utc: parsed.timeUtc
      });
    } else {
      console.debug("VOYAGER: ISS position updated.", {
        latitude: parsed.latitude,
        longitude: parsed.longitude,
        altitude_km: parsed.altitudeKm,
        time_utc: parsed.timeUtc
      });
    }

    return true;
  } catch (error) {
    if (isAbortError(error)) return false;

    state.consecutivePositionFailures += 1;
    state.positionRetryAfterMs =
      error instanceof ApiError && error.retryAfterSeconds !== null
        ? error.retryAfterSeconds * 1000
        : 0;
    const isNetwork = error instanceof ApiError && error.isNetworkError;
    const isUpstream = error instanceof ApiError && (error.status === 502 || error.status === 503);

    if (state.consecutivePositionFailures === 1) {
      console.error("VOYAGER: ISS position update failed.", error.message);
    }

    if (isNetwork) {
      state.isBackendOnline = false;
      state.lastBackendState = "offline";
      setBackendStatus("offline", "API OFFLINE");
      setTelemetryStatus("offline", "OFFLINE");
      setTrackingFeedback(
        state.hasValidPosition
          ? "Backend API is unreachable. Displaying the last successfully calculated position."
          : "Backend API is unreachable. Start the FastAPI server or check your connection.",
        { showRetry: true, tone: "error" }
      );
    } else if (isUpstream) {
      setTelemetryStatus("degraded", "DEGRADED");
      setTrackingFeedback(
        state.hasValidPosition
          ? "CelesTrak data is temporarily unavailable. Showing the last valid position."
          : error.message || "CelesTrak orbital data is temporarily unavailable.",
        { showRetry: true, tone: "warn" }
      );
    } else {
      setTelemetryStatus("degraded", "DEGRADED");
      setTrackingFeedback(
        state.hasValidPosition
          ? "Position update failed. Showing the last successfully calculated position."
          : "Unable to calculate ISS position right now. Retrying automatically.",
        { showRetry: true, tone: "error" }
      );
    }

    return false;
  }
});

async function refreshAfterRecovery() {
  const tasks = [];
  if (!state.hasLoadedMetadata) tasks.push(metadataTask.run());
  if (!state.hasLoadedOrbitalData || Date.now() - state.lastOrbitalFetchMs >= ORBITAL_REFRESH_MS) {
    tasks.push(orbitalDataTask.run());
  }
  tasks.push(positionTask.run());
  await Promise.allSettled(tasks);
  scheduleNextPositionPoll();
}

// ==========================================
// SCHEDULING (NON-OVERLAPPING, VISIBILITY-AWARE)
// ==========================================

function clearTimer(key) {
  if (state.timers[key] !== null) {
    clearTimeout(state.timers[key]);
    state.timers[key] = null;
  }
}

function isPageHidden() {
  return typeof document !== "undefined" && document.hidden;
}

function scheduleNextPositionPoll() {
  clearTimer("position");
  if (state.isDestroyed || isPageHidden() || !state.isBackendOnline) {
    return;
  }
  const backoff = computeBackoffDelay(
    POSITION_REFRESH_MS,
    state.consecutivePositionFailures,
    60_000
  );
  const delay = Math.min(Math.max(backoff, state.positionRetryAfterMs), 120_000);
  state.timers.position = setTimeout(async () => {
    state.timers.position = null;
    if (state.isDestroyed || isPageHidden() || !state.isBackendOnline) return;

    await positionTask.run();

    if (
      state.isBackendOnline &&
      (!state.hasLoadedOrbitalData ||
        Date.now() - state.lastOrbitalFetchMs >= ORBITAL_REFRESH_MS)
    ) {
      await orbitalDataTask.run();
    }

    if (state.isBackendOnline && !state.hasLoadedMetadata) {
      await metadataTask.run();
    }

    scheduleNextPositionPoll();
  }, delay);
}

function scheduleNextHealthPoll() {
  clearTimer("health");
  if (state.isDestroyed || isPageHidden()) {
    return;
  }
  const delay = state.isBackendOnline
    ? HEALTH_REFRESH_MS
    : computeBackoffDelay(5000, state.consecutiveHealthFailures, 60_000);

  state.timers.health = setTimeout(async () => {
    state.timers.health = null;
    if (state.isDestroyed || isPageHidden()) return;
    const result = await healthTask.run();
    if (result.recovered && !state.isDestroyed) {
      await refreshAfterRecovery();
    }
    scheduleNextHealthPoll();
  }, delay);
}

function handleVisibilityChange() {
  if (state.isDestroyed) return;

  if (isPageHidden()) {
    clearTimer("position");
    clearTimer("health");
    if (hasActiveViewer()) {
      state.viewer.useDefaultRenderLoop = false;
    }
    return;
  }

  updateUTCClock();
  if (hasActiveViewer()) {
    state.viewer.useDefaultRenderLoop = true;
    syncSunLighting(true);
    state.viewer.resize();
    requestSceneRender();
  }

  void triggerImmediateSync();
}

async function triggerImmediateSync() {
  if (state.isDestroyed) return;
  clearTimer("position");
  clearTimer("health");

  if (!state.isBackendOnline) {
    setBackendStatus("connecting", "CONNECTING");
    setTelemetryStatus("connecting", "SYNCING");
  }

  state.positionRetryAfterMs = 0;
  const { healthy } = await healthTask.run();
  if (healthy && !state.isDestroyed) {
    await refreshAfterRecovery();
  }
  scheduleNextHealthPoll();
}

// ==========================================
// DASHBOARD CONTROLS
// ==========================================

function toggleTracking() {
  if (!hasActiveViewer() || !state.issEntity) {
    setTrackingFeedback("Waiting for the first valid ISS position before tracking can start.", {
      showRetry: !state.isBackendOnline,
      tone: "muted"
    });
    return;
  }

  if (state.isTrackingISS) {
    state.viewer.trackedEntity = undefined;
    setTrackingButtonState(false);
  } else {
    state.viewer.trackedEntity = state.issEntity;
    setTrackingButtonState(true);
  }
  requestSceneRender();
}

function toggleTrail() {
  setTrailButtonState(!state.isTrailVisible);
  if (state.trailPolyline) {
    state.trailPolyline.show = state.isTrailVisible && state.trailPositions.length >= 2;
    requestSceneRender();
  }
}

function resetGlobeView() {
  if (!hasActiveViewer()) return;
  state.viewer.trackedEntity = undefined;
  setTrackingButtonState(false);
  state.viewer.camera.flyTo({
    destination: INITIAL_CAMERA_DESTINATION,
    duration: prefersReducedMotion() ? 0 : 2
  });
  requestSceneRender();
}

// ==========================================
// LIFECYCLE & CLEANUP
// ==========================================

function destroyVoyager() {
  if (state.isDestroyed) return;
  state.isDestroyed = true;

  if (state.timers.clock !== null) {
    clearInterval(state.timers.clock);
    state.timers.clock = null;
  }
  clearTimer("position");
  clearTimer("health");

  if (state.resizeRafId !== null) {
    cancelAnimationFrame(state.resizeRafId);
    state.resizeRafId = null;
  }
  if (state.resizeObserver) {
    state.resizeObserver.disconnect();
    state.resizeObserver = null;
  }

  state.abortController.abort();

  while (state.cleanups.length > 0) {
    const cleanup = state.cleanups.pop();
    try {
      cleanup?.();
    } catch {
      // Ignore listener teardown errors during shutdown.
    }
  }

  if (hasActiveViewer()) {
    state.viewer.destroy();
  }
  state.viewer = null;
  state.issEntity = null;
  state.trailCollection = null;
  state.trailPolyline = null;
}

async function startVoyager() {
  if (state.isStarted || state.isDestroyed) return;
  state.isStarted = true;

  setTrailButtonState(state.isTrailVisible);
  setTrackingButtonState(false);
  setBackendStatus("connecting", "CONNECTING");
  setTelemetryStatus("connecting", "SYNCING");

  updateUTCClock();
  state.timers.clock = setInterval(updateUTCClock, 1000);

  try {
    initializeCesium();
    setGlobeControlsEnabled(true);
  } catch (error) {
    state.hasGlobeInitError = true;
    setGlobeControlsEnabled(false);
    console.error("VOYAGER: Cesium initialization failed.", error);
    showGlobeError(
      "The 3D globe could not be initialized. Check WebGL support or browser console details. Numeric telemetry will continue updating."
    );
  }

  const bind = (target, event, handler) => {
    if (!target) return;
    target.addEventListener(event, handler);
    state.cleanups.push(() => target.removeEventListener(event, handler));
  };

  bind(ui.trackButton, "click", toggleTracking);
  bind(ui.trailButton, "click", toggleTrail);
  bind(ui.resetButton, "click", resetGlobeView);
  bind(ui.retryButton, "click", () => {
    void triggerImmediateSync();
  });
  bind(document, "visibilitychange", handleVisibilityChange);
  bind(window, "pagehide", destroyVoyager);

  const { healthy } = await healthTask.run();
  if (healthy && !state.isDestroyed) {
    await Promise.allSettled([metadataTask.run(), orbitalDataTask.run(), positionTask.run()]);
  }

  if (!state.isDestroyed) {
    scheduleNextPositionPoll();
    scheduleNextHealthPoll();
    console.info("VOYAGER SAT TRACKER: dashboard initialized.");
  }
}

if (import.meta.hot) {
  import.meta.hot.dispose(destroyVoyager);
}

void startVoyager();
