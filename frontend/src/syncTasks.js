// Network fetch tasks for health, catalog, selected spacecraft state, and fleet batch updates.

import { ApiError, createSingleFlight } from "./api.js";
import { getCategoryStyle } from "./config.js";
import { derivePositionStatus, mapPositionError } from "./syncStatus.js";
import { validatePositionPayload } from "./telemetry.js";

export function createSyncTasks({ store, api, getGlobe, config, runtime, appAbort }) {
  const isAbort = (err) => runtime.destroyed || (err instanceof ApiError && err.isAbort);

  function findSatellite(noradId) {
    return store.get().catalog.find((s) => s.norad_id === noradId) || null;
  }

  const healthTask = createSingleFlight(async () => {
    try {
      const health = await api.getHealth(appAbort.signal);
      const healthy = health?.status?.toLowerCase() === "healthy";
      const wasOffline = runtime.lastBackendTone === "offline";
      runtime.healthFailures = 0;

      const nextTone = healthy ? "online" : "connecting";
      if (runtime.lastBackendTone !== nextTone) {
        runtime.lastBackendTone = nextTone;
        if (healthy) console.info("VOYAGER: Backend API is online.");
      }
      store.set({
        isBackendOnline: healthy,
        backendTone: nextTone,
        backendLabel: healthy ? "ONLINE" : "CHECKING"
      });
      if (healthy && wasOffline) {
        runtime.positionFailures = 0;
        runtime.fleetFailures = 0;
        runtime.positionRetryAfterMs = 0;
        runtime.fleetRetryAfterMs = 0;
      }
      return { healthy, recovered: healthy && wasOffline };
    } catch (error) {
      if (isAbort(error)) return { healthy: false, recovered: false };
      runtime.healthFailures += 1;
      if (runtime.lastBackendTone !== "offline") {
        runtime.lastBackendTone = "offline";
        console.error("VOYAGER: Backend health check failed.", error.message);
      }
      store.set({
        isBackendOnline: false,
        backendTone: "offline",
        backendLabel: "OFFLINE",
        telemetryTone: "error",
        telemetryLabel: "OFFLINE",
        feedbackMsg: runtime.hasValidSelectedPosition
          ? "Backend API is unreachable. Showing the last calculated position."
          : "Backend API is unreachable. Verify the FastAPI server is running.",
        feedbackTone: "error",
        showRetry: true,
        fleetStatusText: "API offline",
        ...(runtime.hasLoadedCatalog
          ? {}
          : {
              catalogLoading: false,
              catalogError: "Unable to reach the Voyager API to load the satellite directory."
            })
      });
      return { healthy: false, recovered: false };
    }
  });

  const catalogTask = createSingleFlight(async () => {
    store.set({ catalogLoading: true, catalogError: null });
    try {
      const result = await api.loadCatalogOrFallback(appAbort.signal);
      const { satellites, categories, mode } = result;
      runtime.hasLoadedCatalog = true;

      const currentId = store.get().selectedNoradId;
      const preferred = satellites.find((s) => s.norad_id === currentId) || satellites[0] || null;
      const cadenceMs = preferred?.recommended_update_interval_seconds
        ? Math.max(preferred.recommended_update_interval_seconds, 1) * 1000
        : config.defaultPositionRefreshMs;

      store.set({
        apiMode: mode,
        catalog: satellites,
        categories,
        catalogLoading: false,
        catalogError: null,
        selectedNoradId: preferred ? preferred.norad_id : currentId,
        cadenceMs,
        showFleet: mode === "multi" ? store.get().showFleet : false,
        fleetStatusText: mode === "legacy-iss" ? "Legacy ISS mode" : `${satellites.length} cataloged`
      });

      if (mode === "legacy-iss") getGlobe()?.setAllSatellitesVisible(false);
      if (preferred) {
        getGlobe()?.setSelectedSatellite(preferred.norad_id, {
          category: preferred.category,
          orbitRegime: preferred.orbit_regime
        });
      }
      return true;
    } catch (error) {
      if (isAbort(error)) return false;
      console.error("VOYAGER: Failed to load satellite catalog.", error.message);
      store.set({
        catalogLoading: false,
        catalogError: "Could not load satellite directory from the backend."
      });
      return false;
    }
  });

  function applySelectedPosition(parsed, { appendTrail = true } = {}) {
    const noradId = parsed.noradId ?? store.get().selectedNoradId;
    const sat = findSatellite(noradId);
    const orbitRegime = sat?.orbit_regime || "LEO";

    runtime.hasValidSelectedPosition = true;
    runtime.positionFailures = 0;
    runtime.positionRetryAfterMs = 0;
    runtime.fleetPositions.set(noradId, parsed);
    runtime.lastBackendTone = "online";

    const nextCadence = parsed.recommendedUpdateIntervalSeconds
      ? Math.max(parsed.recommendedUpdateIntervalSeconds, 1) * 1000
      : store.get().cadenceMs;

    store.set({
      isBackendOnline: true,
      backendTone: "online",
      backendLabel: "ONLINE",
      selectedPosition: parsed,
      propagationModel: parsed.propagationModel,
      cadenceMs: nextCadence,
      ...derivePositionStatus(parsed)
    });

    getGlobe()?.upsertSatellitePosition({
      noradId,
      label: sat?.catalog_name || sat?.short_name || parsed.satellite,
      category: sat?.category || parsed.category || "",
      orbitRegime,
      latitude: parsed.latitude,
      longitude: parsed.longitude,
      altitudeKm: parsed.altitudeKm,
      timeUtc: parsed.timeUtc,
      timestampMs: parsed.timestampMs,
      appendTrail
    });

    if (runtime.pendingFocusOnFix) {
      runtime.pendingFocusOnFix = false;
      getGlobe()?.focusOnPosition({
        longitude: parsed.longitude,
        latitude: parsed.latitude,
        orbitRegime,
        altitudeKm: parsed.altitudeKm
      });
    }
  }

  async function fetchSelectedPosition(version, signal) {
    const { selectedNoradId: noradId, apiMode } = store.get();
    try {
      const raw =
        apiMode === "legacy-iss"
          ? await api.getLegacyIssPosition(signal)
          : await api.getPosition(noradId, { recordTrail: true }, signal);
      if (version !== runtime.selectionVersion || runtime.destroyed) return false;
      applySelectedPosition(validatePositionPayload(raw), { appendTrail: true });
      return true;
    } catch (error) {
      if (isAbort(error) || version !== runtime.selectionVersion) return false;
      runtime.positionFailures += 1;
      runtime.positionRetryAfterMs =
        error instanceof ApiError && error.retryAfterSeconds !== null
          ? error.retryAfterSeconds * 1000
          : 0;
      if (runtime.positionFailures === 1) {
        console.error(`VOYAGER: Position fetch failed for NORAD ${noradId}.`, error.message);
      }
      const mapped = mapPositionError(error, {
        hasValidPosition: runtime.hasValidSelectedPosition
      });
      if (mapped.isOffline) runtime.lastBackendTone = "offline";
      store.set(mapped.patch);
      return false;
    }
  }

  async function fetchSelectedOrbitalData(version, signal) {
    const { selectedNoradId: noradId, apiMode } = store.get();
    try {
      const data =
        apiMode === "legacy-iss"
          ? await api.getLegacyIssOrbitalData(signal)
          : await api.getOrbitalData(noradId, signal);
      if (version !== runtime.selectionVersion || runtime.destroyed) return false;
      store.set({ selectedOrbitalData: data });
      runtime.lastOrbitalFetchMs = Date.now();
      return true;
    } catch (error) {
      if (!isAbort(error) && version === runtime.selectionVersion) {
        console.warn(`VOYAGER: Orbital data unavailable for NORAD ${noradId}.`, error.message);
      }
      return false;
    }
  }

  async function fetchSelectedOrbitPath(version, signal) {
    const { selectedNoradId: noradId, apiMode } = store.get();
    if (apiMode === "legacy-iss") return false;
    const sat = findSatellite(noradId);
    const accent = getCategoryStyle(sat?.category).color;
    const isSlow = sat?.orbit_regime === "GEO" || sat?.orbit_regime === "GSO" || sat?.orbit_regime === "MEO";
    try {
      const data = await api.getOrbitPath(noradId, { includePastMinutes: isSlow ? 60 : 15 }, signal);
      if (version !== runtime.selectionVersion || runtime.destroyed) return false;
      getGlobe()?.setOrbitPath(data, accent);
      store.set({ selectedOrbitPath: data });
      runtime.lastOrbitPathFetchMs = Date.now();
      return true;
    } catch (error) {
      if (!isAbort(error) && version === runtime.selectionVersion) {
        console.warn(`VOYAGER: Orbit path unavailable for NORAD ${noradId}.`, error.message);
      }
      return false;
    }
  }

  async function fetchSelectedTrail(version, signal) {
    const { selectedNoradId: noradId, apiMode } = store.get();
    if (apiMode === "legacy-iss") return false;
    const sat = findSatellite(noradId);
    const accent = getCategoryStyle(sat?.category).color;
    try {
      const data = await api.getTrail(noradId, { limit: config.maxTrailPoints }, signal);
      if (version !== runtime.selectionVersion || runtime.destroyed) return false;
      if (Array.isArray(data?.points) && data.points.length > 0) {
        getGlobe()?.setTrailHistory(data.points, accent);
      }
      return true;
    } catch (error) {
      if (!isAbort(error) && version === runtime.selectionVersion) {
        console.debug(`VOYAGER: Trail history unavailable for NORAD ${noradId}.`, error.message);
      }
      return false;
    }
  }

  const fleetTask = createSingleFlight(async () => {
    const s = store.get();
    if (s.apiMode !== "multi" || !s.showFleet || !s.isBackendOnline || !runtime.hasLoadedCatalog) {
      return false;
    }
    try {
      const data = await api.getBatchPositions({}, appAbort.signal);
      const positions = Array.isArray(data?.positions) ? data.positions : [];
      const errorCount = Number(data?.error_count || 0);
      const currentSelected = store.get().selectedNoradId;
      let updated = 0;

      for (const raw of positions) {
        try {
          const parsed = validatePositionPayload(raw);
          if (parsed.noradId === null) continue;
          runtime.fleetPositions.set(parsed.noradId, parsed);
          updated += 1;
          // Preserve full catalog label owned by the selected-position task.
          if (parsed.noradId === currentSelected && runtime.hasValidSelectedPosition) continue;
          const sat = findSatellite(parsed.noradId);
          getGlobe()?.upsertSatellitePosition({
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
          // Ignore malformed individual entries.
        }
      }

      runtime.fleetFailures = errorCount > 0 && updated === 0 ? runtime.fleetFailures + 1 : 0;
      runtime.fleetRetryAfterMs = 0;
      const total = store.get().catalog.length || updated;
      store.set({
        fleetStatusText:
          errorCount > 0
            ? `${updated}/${total} tracked (${errorCount} unavailable)`
            : `${updated}/${total} tracked`
      });
      return updated > 0;
    } catch (error) {
      if (isAbort(error)) return false;
      runtime.fleetFailures += 1;
      runtime.fleetRetryAfterMs =
        error instanceof ApiError && error.retryAfterSeconds !== null
          ? error.retryAfterSeconds * 1000
          : 0;
      if (runtime.fleetFailures === 1) console.warn("VOYAGER: Fleet batch update failed.", error.message);
      store.set({ fleetStatusText: "Fleet update paused" });
      return false;
    }
  });

  return {
    findSatellite,
    healthTask,
    catalogTask,
    fleetTask,
    applySelectedPosition,
    fetchSelectedPosition,
    fetchSelectedOrbitalData,
    fetchSelectedOrbitPath,
    fetchSelectedTrail
  };
}
