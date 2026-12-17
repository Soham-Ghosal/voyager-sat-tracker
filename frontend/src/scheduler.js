// Non-overlapping timer & lifecycle scheduler coordinating abortable satellite
// selection, exponential backoff, Retry-After delays, and tab visibility.

import { createSyncTasks } from "./syncTasks.js";
import { computeBackoffDelay } from "./telemetry.js";

export function createScheduler({ store, api, getGlobe, config }) {
  const appAbort = new AbortController();
  const timers = { position: null, fleet: null, health: null };

  const runtime = {
    selectionAbort: null,
    selectionVersion: 0,
    hasInitialized: false,
    hasLoadedCatalog: false,
    hasValidSelectedPosition: false,
    pendingFocusOnFix: false,
    lastOrbitalFetchMs: 0,
    lastOrbitPathFetchMs: 0,
    positionRetryAfterMs: 0,
    fleetRetryAfterMs: 0,
    healthFailures: 0,
    positionFailures: 0,
    fleetFailures: 0,
    lastBackendTone: null,
    fleetPositions: new Map(),
    destroyed: false
  };

  const tasks = createSyncTasks({ store, api, getGlobe, config, runtime, appAbort });
  const isHidden = () => typeof document !== "undefined" && document.hidden;

  function clearTimer(key) {
    if (timers[key] !== null) {
      clearTimeout(timers[key]);
      timers[key] = null;
    }
  }

  function schedulePositionPoll() {
    clearTimer("position");
    const s = store.get();
    if (runtime.destroyed || isHidden() || !s.isBackendOnline || !s.autoRefresh) return;

    const backoff = computeBackoffDelay(s.cadenceMs, runtime.positionFailures, 60_000);
    const delay = Math.min(Math.max(backoff, runtime.positionRetryAfterMs), 120_000);
    const version = runtime.selectionVersion;
    const signal = runtime.selectionAbort?.signal || appAbort.signal;

    timers.position = setTimeout(async () => {
      timers.position = null;
      const cur = store.get();
      if (
        runtime.destroyed ||
        isHidden() ||
        !cur.isBackendOnline ||
        !cur.autoRefresh ||
        version !== runtime.selectionVersion
      ) {
        return;
      }
      await tasks.fetchSelectedPosition(version, signal);
      if (version !== runtime.selectionVersion || runtime.destroyed || !store.get().isBackendOnline) {
        return;
      }
      const now = Date.now();
      if (now - runtime.lastOrbitalFetchMs >= config.orbitalRefreshMs) {
        await tasks.fetchSelectedOrbitalData(version, signal);
      }
      if (now - runtime.lastOrbitPathFetchMs >= config.orbitPathRefreshMs) {
        await tasks.fetchSelectedOrbitPath(version, signal);
      }
      if (version === runtime.selectionVersion) schedulePositionPoll();
    }, delay);
  }

  function scheduleFleetPoll() {
    clearTimer("fleet");
    const s = store.get();
    if (
      runtime.destroyed ||
      isHidden() ||
      !s.isBackendOnline ||
      !s.showFleet ||
      !s.autoRefresh ||
      s.apiMode !== "multi"
    ) {
      return;
    }
    const backoff = computeBackoffDelay(config.fleetRefreshMs, runtime.fleetFailures, 120_000);
    const delay = Math.min(Math.max(backoff, runtime.fleetRetryAfterMs), 120_000);

    timers.fleet = setTimeout(async () => {
      timers.fleet = null;
      const cur = store.get();
      if (runtime.destroyed || isHidden() || !cur.isBackendOnline || !cur.showFleet || !cur.autoRefresh) {
        return;
      }
      await tasks.fleetTask.run();
      scheduleFleetPoll();
    }, delay);
  }

  function scheduleHealthPoll() {
    clearTimer("health");
    if (runtime.destroyed || isHidden()) return;
    const delay = store.get().isBackendOnline
      ? config.healthRefreshMs
      : computeBackoffDelay(5000, runtime.healthFailures, 60_000);

    timers.health = setTimeout(async () => {
      timers.health = null;
      if (runtime.destroyed || isHidden()) return;
      const { recovered } = await tasks.healthTask.run();
      if (recovered && !runtime.destroyed) await resumeAfterRecovery();
      scheduleHealthPoll();
    }, delay);
  }

  async function selectSatellite(noradId, { flyTo = true } = {}) {
    if (runtime.destroyed) return;
    runtime.selectionAbort?.abort();
    runtime.selectionAbort = new AbortController();
    runtime.selectionVersion += 1;
    const version = runtime.selectionVersion;
    const { signal } = runtime.selectionAbort;

    clearTimer("position");
    runtime.hasValidSelectedPosition = false;
    runtime.positionFailures = 0;
    runtime.positionRetryAfterMs = 0;
    runtime.lastOrbitalFetchMs = 0;
    runtime.lastOrbitPathFetchMs = 0;
    runtime.pendingFocusOnFix = Boolean(flyTo);

    const sat = tasks.findSatellite(noradId);
    const cadenceMs = sat?.recommended_update_interval_seconds
      ? Math.max(sat.recommended_update_interval_seconds, 1) * 1000
      : config.defaultPositionRefreshMs;

    store.set({
      selectedNoradId: noradId,
      selectedPosition: null,
      selectedOrbitalData: null,
      selectedOrbitPath: null,
      propagationModel: null,
      cadenceMs,
      telemetryTone: "warn",
      telemetryLabel: "SYNCING",
      feedbackMsg: `Fetching GP elements for ${sat?.name || `NORAD ${noradId}`}…`,
      feedbackTone: "muted",
      showRetry: false
    });

    getGlobe()?.setSelectedSatellite(noradId, {
      category: sat?.category || "",
      orbitRegime: sat?.orbit_regime || "LEO"
    });

    const cached = runtime.fleetPositions.get(noradId);
    if (cached) tasks.applySelectedPosition(cached, { appendTrail: false });

    if (!store.get().isBackendOnline) {
      store.set({
        telemetryTone: "error",
        telemetryLabel: "OFFLINE",
        feedbackMsg: "Backend API is unreachable.",
        feedbackTone: "error",
        showRetry: true
      });
      return;
    }

    store.set({ loadingText: `Loading ${sat?.short_name || `NORAD ${noradId}`}…` });
    await Promise.allSettled([
      tasks.fetchSelectedPosition(version, signal),
      tasks.fetchSelectedOrbitalData(version, signal),
      tasks.fetchSelectedOrbitPath(version, signal),
      tasks.fetchSelectedTrail(version, signal)
    ]);

    if (version === runtime.selectionVersion && !runtime.destroyed) {
      store.set({ loadingText: "" });
      schedulePositionPoll();
    }
  }

  async function resumeAfterRecovery({ allowFly = true } = {}) {
    if (!runtime.hasLoadedCatalog) await tasks.catalogTask.run();
    if (runtime.destroyed) return;
    await selectSatellite(store.get().selectedNoradId, {
      flyTo: allowFly && runtime.hasInitialized && !runtime.hasValidSelectedPosition
    });
    runtime.hasInitialized = true;
    if (store.get().showFleet && store.get().apiMode === "multi") {
      void tasks.fleetTask.run().finally(scheduleFleetPoll);
    }
  }

  async function triggerImmediateSync() {
    if (runtime.destroyed) return;
    clearTimer("position");
    clearTimer("fleet");
    clearTimer("health");
    runtime.positionRetryAfterMs = 0;
    runtime.fleetRetryAfterMs = 0;

    if (!config.isApiConfigured) {
      store.set({
        isBackendOnline: false,
        backendTone: "offline",
        backendLabel: "UNCONFIGURED",
        telemetryTone: "error",
        telemetryLabel: "UNCONFIGURED",
        feedbackMsg:
          "Backend API URL is not configured for this production build. Set VITE_API_BASE_URL to your HTTPS backend.",
        feedbackTone: "error",
        showRetry: false,
        catalogLoading: false,
        catalogError: "Backend API URL is not configured (VITE_API_BASE_URL missing).",
        fleetStatusText: "API unconfigured"
      });
      console.error("VOYAGER: VITE_API_BASE_URL is required in production builds.");
      return;
    }

    if (config.isMixedContent) {
      console.warn(
        "VOYAGER: VITE_API_BASE_URL uses http:// on an https:// page and may be blocked by browser mixed-content policies."
      );
    }

    if (!store.get().isBackendOnline) {
      store.set({
        backendTone: "connecting",
        backendLabel: "CONNECTING",
        telemetryTone: "warn",
        telemetryLabel: "SYNCING"
      });
    }

    const { healthy } = await tasks.healthTask.run();
    if (healthy && !runtime.destroyed) await resumeAfterRecovery({ allowFly: runtime.hasInitialized });
    scheduleHealthPoll();
  }

  function setAutoRefresh(enabled) {
    const next = Boolean(enabled);
    store.set({ autoRefresh: next });
    if (next) {
      schedulePositionPoll();
      scheduleFleetPoll();
    } else {
      clearTimer("position");
      clearTimer("fleet");
    }
  }

  function onFleetVisibilityChange(visible) {
    const s = store.get();
    if (s.apiMode !== "multi") return;
    if (visible && s.isBackendOnline) {
      void tasks.fleetTask.run().finally(scheduleFleetPoll);
    } else {
      clearTimer("fleet");
      store.set({ fleetStatusText: visible ? "API offline" : "Fleet hidden" });
    }
  }

  function handleVisibilityChange() {
    if (runtime.destroyed) return;
    if (isHidden()) {
      clearTimer("position");
      clearTimer("fleet");
      clearTimer("health");
      getGlobe()?.setPaused(true);
      return;
    }
    getGlobe()?.setPaused(false);
    if (store.get().autoRefresh) {
      void triggerImmediateSync();
    } else {
      scheduleHealthPoll();
    }
  }

  async function start() {
    if (runtime.destroyed) return;
    document.addEventListener("visibilitychange", handleVisibilityChange);
    await triggerImmediateSync();
  }

  function destroy() {
    if (runtime.destroyed) return;
    runtime.destroyed = true;
    clearTimer("position");
    clearTimer("fleet");
    clearTimer("health");
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    runtime.selectionAbort?.abort();
    appAbort.abort();
  }

  return {
    start,
    selectSatellite,
    triggerImmediateSync,
    setAutoRefresh,
    onFleetVisibilityChange,
    destroy
  };
}
