// Minimal reactive application store separating state from presentation.

export function createInitialState(config, { defaultLeftOpen = true } = {}) {
  return {
    apiMode: "detecting", // "detecting" | "multi" | "legacy-iss"
    apiConfigured: Boolean(config.isApiConfigured),
    apiBaseUrl: config.apiBaseUrl,
    backendTone: "connecting", // "online" | "connecting" | "warn" | "offline"
    backendLabel: "CONNECTING",
    isBackendOnline: false,

    catalog: [],
    categories: [],
    catalogLoading: true,
    catalogError: null,
    searchQuery: "",
    activeCategory: "",

    selectedNoradId: config.defaultNoradId,
    selectedPosition: null,
    selectedOrbitalData: null,
    selectedOrbitPath: null,
    propagationModel: null,

    telemetryTone: "warn", // "nominal" | "warn" | "error"
    telemetryLabel: "SYNCING",
    feedbackMsg: "Connecting to tracking API…",
    feedbackTone: "muted", // "muted" | "warn" | "error"
    showRetry: false,

    cadenceMs: config.defaultPositionRefreshMs,
    fleetStatusText: "---",
    autoRefresh: true,

    showOrbit: true,
    showTrail: true,
    showGroundTrack: true,
    showFleet: true,
    showLabels: true,
    lightingEnabled: true,
    isTracking: false,
    imageryModeId: "orbital",
    globeReady: false,

    leftOpen: Boolean(defaultLeftOpen),
    rightOpen: true,
    mobileTab: "telemetry", // "telemetry" | "mission" | "directory"
    settingsOpen: false,

    loadingText: "",
    globeNotice: "",
    globeError: ""
  };
}

export function createStore(initialState) {
  let state = { ...initialState };
  const listeners = new Set();

  return {
    get() {
      return state;
    },
    set(partial) {
      if (!partial || typeof partial !== "object") return false;
      const prev = state;
      let changed = false;
      const changedKeys = [];

      for (const key of Object.keys(partial)) {
        if (!Object.is(prev[key], partial[key])) {
          changed = true;
          changedKeys.push(key);
        }
      }
      if (!changed) return false;

      state = { ...prev, ...partial };
      for (const listener of listeners) {
        listener(state, prev, changedKeys);
      }
      return true;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
}
