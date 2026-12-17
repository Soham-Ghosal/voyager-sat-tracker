// CesiumJS imagery layer & solar day/night lighting manager.
// Uses bundled offline NaturalEarthII + verified public-domain NASA GIBS
// (Blue Marble, VIIRS City Lights, VIIRS NOAA-20 True Color) + optional OSM.

import * as Cesium from "cesium";
import { NIGHT_LIGHTS_MAX_LEVEL, NIGHT_LIGHTS_URL, getImageryMode } from "../config.js";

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
  { initialMode = "orbital", initialLighting = true, onNotice = () => {}, onClearNotice = () => {}, onRender = () => {} } = {}
) {
  const dayLayers = new Map();
  const warnedModes = new Set();
  const cleanups = [];

  let nightLightsLayer = null;
  let currentMode = getImageryMode(initialMode);
  let lightingEnabled = Boolean(initialLighting);
  let hadTileErrorInBatch = false;
  let hasActiveWarning = false;
  let wasLoadingTiles = false;

  function isActive() {
    return Boolean(viewer && !viewer.isDestroyed());
  }

  function bindProviderError(provider, modeId, label) {
    const remove = provider.errorEvent.addEventListener(() => {
      hadTileErrorInBatch = true;
      if (!warnedModes.has(modeId)) {
        warnedModes.add(modeId);
        console.warn(`VOYAGER: ${label} tiles could not be loaded; using bundled Natural Earth II.`);
      }
      if (!hasActiveWarning) {
        hasActiveWarning = true;
        onNotice(`${label} imagery is temporarily unavailable. Showing bundled Natural Earth II.`);
      }
    });
    cleanups.push(remove);
  }

  function ensureNightLightsLayer() {
    if (nightLightsLayer || !isActive()) return nightLightsLayer;
    const provider = new Cesium.UrlTemplateImageryProvider({
      url: NIGHT_LIGHTS_URL,
      minimumLevel: 0,
      maximumLevel: NIGHT_LIGHTS_MAX_LEVEL,
      credit: "NASA GIBS / VIIRS City Lights 2012"
    });
    bindProviderError(provider, "night", "NASA VIIRS night lights");
    nightLightsLayer = new Cesium.ImageryLayer(provider, {
      dayAlpha: 0.0,
      nightAlpha: 0.95,
      brightness: 1.45,
      contrast: 1.12,
      gamma: 0.95,
      show: false
    });
    viewer.imageryLayers.add(nightLightsLayer);
    return nightLightsLayer;
  }

  function getOrCreateDayLayer(mode) {
    const existing = dayLayers.get(mode.id);
    if (existing) return existing;

    const provider = new Cesium.UrlTemplateImageryProvider({
      url: mode.dayUrl,
      minimumLevel: 0,
      maximumLevel: mode.dayMaxLevel,
      credit: mode.attributionText
    });
    bindProviderError(provider, mode.id, mode.label);

    const layer = new Cesium.ImageryLayer(provider, {
      alpha: 1.0,
      brightness: mode.id === "map" ? 0.92 : 1.05,
      contrast: mode.id === "clouds" ? 1.06 : 1.04,
      show: false
    });

    const insertIndex = nightLightsLayer
      ? viewer.imageryLayers.indexOf(nightLightsLayer)
      : undefined;
    viewer.imageryLayers.add(layer, insertIndex);
    dayLayers.set(mode.id, layer);
    return layer;
  }

  function applyLightingState() {
    if (!isActive()) return;
    const globe = viewer.scene.globe;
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
    if (viewer.scene.skyAtmosphere) {
      viewer.scene.skyAtmosphere.show = true;
    }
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
    getOrCreateDayLayer(currentMode);
    for (const [id, layer] of dayLayers.entries()) {
      layer.show = id === currentMode.id;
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
      while (cleanups.length > 0) {
        try {
          cleanups.pop()?.();
        } catch {
          // Ignore teardown errors.
        }
      }
      dayLayers.clear();
      nightLightsLayer = null;
    }
  };
}
