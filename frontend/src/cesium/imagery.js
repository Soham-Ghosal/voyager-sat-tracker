// CesiumJS imagery layer & solar day/night lighting manager.
// Uses bundled offline NaturalEarthII + verified public-domain NASA GIBS
// (Blue Marble, VIIRS City Lights, complete daily VIIRS NOAA-20 True Color) + optional OSM.

import * as Cesium from "cesium";
import {
  NIGHT_LIGHTS_MAX_LEVEL,
  NIGHT_LIGHTS_URL,
  getCompleteGibsDateCandidates,
  getImageryMode
} from "../config.js";

export function createOfflineBaseLayer() {
  return Cesium.ImageryLayer.fromProviderAsync(
    Cesium.TileMapServiceImageryProvider.fromUrl(
      Cesium.buildModuleUrl("Assets/Textures/NaturalEarthII"),
      { maximumLevel: 2 }
    )
  );
}

export function createImageryManager(
  viewer,
  {
    initialMode = "orbital",
    initialLighting = true,
    onNotice = () => {},
    onClearNotice = () => {},
    onRender = () => {}
  } = {}
) {
  const dayLayers = new Map(); // modeId -> { layer, removeError }
  const dateCandidates = getCompleteGibsDateCandidates();
  const modeDateIndex = new Map();
  const warnedModes = new Set();
  const cleanups = [];

  let nightLightsLayer = null;
  let currentMode = getImageryMode(initialMode);
  let lightingEnabled = Boolean(initialLighting);
  let hadTileErrorInBatch = false;
  let hasActiveWarning = false;
  let wasLoadingTiles = false;

  const isActive = () => Boolean(viewer && !viewer.isDestroyed());

  function reportTileFailure(modeId, label, fallbackText) {
    hadTileErrorInBatch = true;
    if (!warnedModes.has(modeId)) {
      warnedModes.add(modeId);
      console.warn(`VOYAGER: ${label} tiles could not be loaded; using ${fallbackText}.`);
    }
    if (!hasActiveWarning) {
      hasActiveWarning = true;
      onNotice(`${label} imagery is temporarily unavailable. Showing ${fallbackText}.`);
    }
  }

  function ensureNightLightsLayer() {
    if (nightLightsLayer || !isActive()) return nightLightsLayer;
    const provider = new Cesium.UrlTemplateImageryProvider({
      url: NIGHT_LIGHTS_URL,
      minimumLevel: 0,
      maximumLevel: NIGHT_LIGHTS_MAX_LEVEL,
      credit: "NASA GIBS / VIIRS City Lights 2012"
    });
    const removeErr = provider.errorEvent.addEventListener(() => {
      reportTileFailure("night", "NASA VIIRS night lights", "bundled Natural Earth II");
    });
    cleanups.push(removeErr);

    // Cesium's GlobeFS multiplies night-side imagery by diffuseIntensity (~0.3);
    // boost brightness so city lights remain crisp while #000000 oceans stay dark.
    nightLightsLayer = new Cesium.ImageryLayer(provider, {
      dayAlpha: 0.0,
      nightAlpha: 0.92,
      brightness: 2.85,
      contrast: 1.22,
      saturation: 1.18,
      gamma: 0.9,
      show: false
    });
    viewer.imageryLayers.add(nightLightsLayer);
    return nightLightsLayer;
  }

  function removeDayLayer(modeId) {
    const entry = dayLayers.get(modeId);
    if (!entry) return;
    try {
      entry.removeError?.();
    } catch {
      // Ignore listener removal errors.
    }
    if (isActive() && viewer.imageryLayers.contains(entry.layer)) {
      viewer.imageryLayers.remove(entry.layer, true);
    }
    dayLayers.delete(modeId);
  }

  function resolveModeUrl(mode) {
    if (!mode.useCompleteDailyDate) return mode.dayUrl;
    const idx = modeDateIndex.get(mode.id) ?? 0;
    const token = dateCandidates[Math.min(idx, dateCandidates.length - 1)];
    return mode.dayUrl.replace("{time}", token);
  }

  function getOrCreateDayLayer(mode) {
    const existing = dayLayers.get(mode.id);
    if (existing) return existing.layer;

    const provider = new Cesium.UrlTemplateImageryProvider({
      url: resolveModeUrl(mode),
      minimumLevel: 0,
      maximumLevel: mode.dayMaxLevel,
      credit: mode.attributionText
    });

    const layerOptions = {
      alpha: 1.0,
      brightness: mode.id === "map" ? 0.92 : 1.05,
      contrast: mode.id === "clouds" ? 1.06 : 1.04,
      show: false
    };
    if (mode.transparentBlackThreshold > 0) {
      // Make pure-black unscanned JPEG swath/polar-night fill transparent so the
      // underlying Blue Marble layer shows seamlessly instead of sharp black seams.
      layerOptions.colorToAlpha = Cesium.Color.BLACK;
      layerOptions.colorToAlphaThreshold = mode.transparentBlackThreshold;
    }

    const layer = new Cesium.ImageryLayer(provider, layerOptions);
    const activeIdx = modeDateIndex.get(mode.id) ?? 0;
    let queuedFallback = false;

    const removeError = provider.errorEvent.addEventListener(() => {
      if (!isActive() || dayLayers.get(mode.id)?.layer !== layer) return;
      if (mode.useCompleteDailyDate && activeIdx < dateCandidates.length - 1) {
        if (queuedFallback) return;
        queuedFallback = true;
        const nextIdx = activeIdx + 1;
        modeDateIndex.set(mode.id, nextIdx);
        console.warn(
          `VOYAGER: ${mode.label} date "${dateCandidates[activeIdx]}" unavailable; retrying "${dateCandidates[nextIdx]}".`
        );
        setTimeout(() => {
          if (!isActive() || dayLayers.get(mode.id)?.layer !== layer) return;
          removeDayLayer(mode.id);
          if (currentMode.id === mode.id) setMode(mode.id);
        }, 0);
        return;
      }
      const fallback = mode.underlayModeId ? "NASA Blue Marble" : "bundled Natural Earth II";
      reportTileFailure(mode.id, mode.label, fallback);
    });

    const insertIndex = nightLightsLayer
      ? viewer.imageryLayers.indexOf(nightLightsLayer)
      : undefined;
    viewer.imageryLayers.add(layer, insertIndex);
    dayLayers.set(mode.id, { layer, removeError });
    return layer;
  }

  function applyLightingState() {
    if (!isActive()) return;
    const { globe, skyAtmosphere } = viewer.scene;
    const lit = Boolean(currentMode.enableLighting && lightingEnabled);
    globe.enableLighting = lit;
    globe.dynamicAtmosphereLighting = lit;
    globe.dynamicAtmosphereLightingFromSun = lit;

    if (currentMode.useNightLights && lightingEnabled) {
      ensureNightLightsLayer();
    }
    if (nightLightsLayer) {
      nightLightsLayer.show = Boolean(currentMode.useNightLights && lightingEnabled);
      viewer.imageryLayers.raiseToTop(nightLightsLayer);
    }
    if (skyAtmosphere) skyAtmosphere.show = true;
    onRender();
  }

  const removeProgress = viewer.scene.globe.tileLoadProgressEvent.addEventListener((remaining) => {
    if (remaining > 0) {
      if (!wasLoadingTiles) {
        wasLoadingTiles = true;
        hadTileErrorInBatch = false;
      }
      return;
    }
    if (wasLoadingTiles && !hadTileErrorInBatch && hasActiveWarning) {
      hasActiveWarning = false;
      onClearNotice();
    }
    wasLoadingTiles = false;
    onRender();
  });
  cleanups.push(removeProgress);

  function setMode(modeId) {
    if (!isActive()) return;
    currentMode = getImageryMode(modeId);
    hadTileErrorInBatch = false;

    const underlay = currentMode.underlayModeId ? getImageryMode(currentMode.underlayModeId) : null;
    if (underlay && underlay.id !== currentMode.id) {
      const underlayLayer = getOrCreateDayLayer(underlay);
      viewer.imageryLayers.raiseToTop(underlayLayer);
    }

    const activeLayer = getOrCreateDayLayer(currentMode);
    viewer.imageryLayers.raiseToTop(activeLayer);

    for (const [id, entry] of dayLayers.entries()) {
      entry.layer.show = id === currentMode.id || Boolean(underlay && id === underlay.id);
    }
    applyLightingState();
  }

  function setLightingEnabled(enabled) {
    lightingEnabled = Boolean(enabled);
    applyLightingState();
  }

  setMode(currentMode.id);

  return {
    setMode,
    setLightingEnabled,
    destroy() {
      for (const id of [...dayLayers.keys()]) {
        removeDayLayer(id);
      }
      while (cleanups.length > 0) {
        try {
          cleanups.pop()?.();
        } catch {
          // Ignore teardown errors.
        }
      }
      nightLightsLayer = null;
    }
  };
}
