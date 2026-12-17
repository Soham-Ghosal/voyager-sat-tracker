// VOYAGER SAT TRACKER — Application Bootstrapper
// Wires the reactive store, FastAPI client, CesiumJS globe, scheduler, and UI views.
// Note: vite-plugin-cesium automatically injects Cesium's widgets.css.

import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/cesium.css";
import "./styles/layout.css";
import "./styles/components.css";
import "./styles/responsive.css";

import { createVoyagerApi } from "./api.js";
import { CesiumGlobe } from "./cesium/viewer.js";
import { loadConfig } from "./config.js";
import { createScheduler } from "./scheduler.js";
import { createInitialState, createStore } from "./state.js";
import { createControlsView } from "./ui/controlsView.js";
import { queryDom } from "./ui/dom.js";
import { createDirectoryView } from "./ui/directoryView.js";
import { createMissionView } from "./ui/missionView.js";
import { createSettingsView } from "./ui/settingsView.js";
import { createTelemetryView } from "./ui/telemetryView.js";

const config = loadConfig();
const els = queryDom();
const store = createStore(
  createInitialState(config, { defaultLeftOpen: window.innerWidth >= 1280 })
);
const api = createVoyagerApi({
  baseUrl: config.apiBaseUrl || "",
  timeoutMs: config.requestTimeoutMs
});

let globe = null;
let destroyed = false;

const scheduler = createScheduler({
  store,
  api,
  getGlobe: () => globe,
  config
});

function handleToggleFleet() {
  const s = store.get();
  if (s.apiMode === "legacy-iss") return;
  const next = !s.showFleet;
  store.set({ showFleet: next });
  globe?.setAllSatellitesVisible(next);
  scheduler.onFleetVisibilityChange(next);
}

function handleToggleLabels() {
  const next = !store.get().showLabels;
  store.set({ showLabels: next });
  globe?.setLabelsVisible(next);
}

const directoryView = createDirectoryView(els, store, {
  onSelect: (sat) => {
    void scheduler.selectSatellite(sat.norad_id, { flyTo: true });
    if (window.innerWidth < 768) store.set({ mobileTab: "telemetry" });
  },
  onRetry: () => void scheduler.triggerImmediateSync(),
  onToggleFleet: handleToggleFleet,
  onToggleLabels: handleToggleLabels
});

const missionView = createMissionView(els, store);

const telemetryView = createTelemetryView(els, store, {
  onRetry: () => void scheduler.triggerImmediateSync()
});

const controlsView = createControlsView(els, store, {
  onToggleTrack: () => {
    if (!globe?.hasSelectedEntity()) {
      store.set({
        feedbackMsg: "Waiting for a valid propagated position before tracking.",
        feedbackTone: "muted",
        showRetry: !store.get().isBackendOnline && store.get().apiConfigured
      });
      return;
    }
    globe.setTracking(!store.get().isTracking);
  },
  onToggleOrbit: () => {
    const next = !store.get().showOrbit;
    store.set({ showOrbit: next });
    globe?.setOrbitVisible(next);
  },
  onToggleTrail: () => {
    const next = !store.get().showTrail;
    store.set({ showTrail: next });
    globe?.setTrailVisible(next);
  },
  onToggleGround: () => {
    const next = !store.get().showGroundTrack;
    store.set({ showGroundTrack: next });
    globe?.setGroundTrackVisible(next);
  },
  onResetCamera: () => globe?.resetView(),
  onFocusSearch: () => directoryView.focusSearch()
});

const settingsView = createSettingsView(els, store, config, {
  onSelectImagery: (modeId) => {
    store.set({ imageryModeId: modeId });
    globe?.setImageryMode(modeId);
  },
  onToggleLighting: () => {
    const next = !store.get().lightingEnabled;
    store.set({ lightingEnabled: next });
    globe?.setLightingEnabled(next);
  },
  onToggleFleet: handleToggleFleet,
  onToggleLabels: handleToggleLabels,
  onToggleAutoRefresh: () => scheduler.setAutoRefresh(!store.get().autoRefresh),
  onReconnect: () => void scheduler.triggerImmediateSync()
});

function destroy() {
  if (destroyed) return;
  destroyed = true;
  window.removeEventListener("pagehide", destroy);
  scheduler.destroy();
  directoryView.destroy();
  missionView.destroy();
  telemetryView.destroy();
  controlsView.destroy();
  settingsView.destroy();
  globe?.destroy();
  globe = null;
}

window.addEventListener("pagehide", destroy);
if (import.meta.hot) {
  import.meta.hot.dispose(destroy);
}

try {
  const initial = store.get();
  globe = new CesiumGlobe(els.cesiumContainer, {
    initialImageryMode: initial.imageryModeId,
    initialLighting: initial.lightingEnabled,
    maxTrailPoints: config.maxTrailPoints,
    onSelectSatellite: (noradId) => void scheduler.selectSatellite(noradId, { flyTo: true }),
    onTrackingChange: (active) => store.set({ isTracking: Boolean(active) }),
    onNotice: (message) => store.set({ globeNotice: message }),
    onClearNotice: () => store.set({ globeNotice: "" })
  });
  store.set({ globeReady: true, globeError: "" });
  console.info("VOYAGER: CesiumJS 3D Earth initialized.");
} catch (error) {
  console.error("VOYAGER: CesiumJS initialization failed.", error);
  store.set({
    globeReady: false,
    globeError:
      "Unable to initialize the 3D Earth globe. Verify WebGL support; propagated telemetry remains available."
  });
}

void scheduler.start();
