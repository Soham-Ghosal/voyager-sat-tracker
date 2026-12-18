// CesiumJS 3D Earth & spacecraft visualization controller.
// No private Cesium Ion tokens or credentials are used.

import * as Cesium from "cesium";
import { getCameraProfileForRegime, getCategoryStyle } from "../config.js";
import { computeTerminatorViewpoint } from "../telemetry.js";
import { createImageryManager, createOfflineBaseLayer } from "./imagery.js";
import { createMarkerManager, parseEntityNoradId } from "./markers.js";
import { createTrackManager } from "./tracks.js";

const LIGHTING_SYNC_INTERVAL_MS = 60_000;
const PICK_THROTTLE_MS = 60;

function prefersReducedMotion() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export class CesiumGlobe {
  constructor(
    container,
    {
      initialImageryMode = "orbital",
      initialLighting = true,
      maxTrailPoints = 180,
      onSelectSatellite = () => {},
      onTrackingChange = () => {},
      onNotice = () => {},
      onClearNotice = () => {}
    } = {}
  ) {
    if (!container) {
      throw new Error('Cesium container element ("cesiumContainer") was not found.');
    }

    this.container = container;
    this.onSelectSatellite = onSelectSatellite;
    this.onTrackingChange = onTrackingChange;
    this.onNotice = onNotice;
    this.onClearNotice = onClearNotice;

    this.selectedNoradId = null;
    this.selectedAccentColor = "#6CE5FF";
    this.isTracking = false;
    this.lastLightingSyncMs = 0;
    this.lastPickMs = 0;
    this.resizeObserver = null;
    this.resizeRafId = null;
    this.eventHandler = null;
    this.cleanups = [];
    this.destroyed = false;

    this._initViewer(initialImageryMode, initialLighting, maxTrailPoints);
  }

  _initViewer(initialImageryMode, initialLighting, maxTrailPoints) {
    // Attribution is rendered visibly and dynamically in the application footer.
    const creditContainer = document.createElement("div");

    const viewer = new Cesium.Viewer(this.container, {
      baseLayer: createOfflineBaseLayer(),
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
      maximumRenderTimeChange: Infinity,
      skyBox: Cesium.SkyBox.createEarthSkyBox(),
      skyAtmosphere: new Cesium.SkyAtmosphere(),
      contextOptions: {
        webgl: { alpha: false, antialias: true, powerPreference: "high-performance" }
      }
    });

    this.viewer = viewer;
    viewer.resolutionScale = Math.min(window.devicePixelRatio || 1, 2);

    const { scene } = viewer;
    const { globe } = scene;

    scene.backgroundColor = Cesium.Color.fromCssColorString("#02050B");
    scene.sun = new Cesium.Sun();
    scene.sun.show = true;
    scene.sun.glowFactor = 1.35;
    scene.moon = new Cesium.Moon();
    scene.moon.show = true;
    scene.highDynamicRange = false;
    scene.fog.enabled = true;
    scene.fog.density = 0.00018;
    scene.postProcessStages.fxaa.enabled = true;

    if (scene.skyAtmosphere) {
      scene.skyAtmosphere.show = true;
      scene.skyAtmosphere.atmosphereLightIntensity = 54.0;
      scene.skyAtmosphere.hueShift = -0.02;
      scene.skyAtmosphere.saturationShift = 0.08;
      scene.skyAtmosphere.brightnessShift = 0.03;
    }

    globe.baseColor = Cesium.Color.fromCssColorString("#060B16");
    globe.showGroundAtmosphere = true;
    globe.atmosphereLightIntensity = 12.0;
    globe.lightingFadeOutDistance = 7_500_000;
    globe.lightingFadeInDistance = 12_000_000;
    globe.nightFadeOutDistance = 500_000;
    globe.nightFadeInDistance = 2_500_000;
    globe.maximumScreenSpaceError = 1.5;
    globe.depthTestAgainstTerrain = false;

    const controller = scene.screenSpaceCameraController;
    controller.minimumZoomDistance = 200_000;
    controller.maximumZoomDistance = 160_000_000;
    controller.enableCollisionDetection = true;

    this.markers = createMarkerManager(viewer);
    this.tracks = createTrackManager(scene, { maxTrailPoints, accentColor: this.selectedAccentColor });
    this.imagery = createImageryManager(viewer, {
      initialMode: initialImageryMode,
      initialLighting,
      onNotice: this.onNotice,
      onClearNotice: this.onClearNotice,
      onRender: () => this.requestRender()
    });
    this.cleanups.push(() => this.imagery.destroy());

    this.syncSunLighting(true);

    const initial = computeTerminatorViewpoint(new Date());
    viewer.camera.setView({
      destination: Cesium.Cartesian3.fromDegrees(initial.longitude, initial.latitude, initial.heightMeters)
    });

    const removeTracked = viewer.trackedEntityChanged.addEventListener((entity) => {
      const selectedEntity = this.markers.getSelectedRecord()?.entity || null;
      const nowTracking = Boolean(entity && selectedEntity && entity === selectedEntity);
      if (nowTracking !== this.isTracking) {
        this.isTracking = nowTracking;
        this.onTrackingChange(nowTracking);
      }
      this.requestRender();
    });
    this.cleanups.push(removeTracked);

    this._bindCanvasEvents();
    this._bindResizeObserver();
    this.requestRender();
  }

  _bindCanvasEvents() {
    const canvas = this.viewer.scene.canvas;
    const handler = new Cesium.ScreenSpaceEventHandler(canvas);
    this.eventHandler = handler;

    handler.setInputAction((movement) => {
      if (!this.isActive()) return;
      const noradId = parseEntityNoradId(this.viewer.scene.pick(movement.position)?.id);
      if (noradId !== null && noradId !== this.selectedNoradId) {
        this.onSelectSatellite(noradId);
      }
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

    handler.setInputAction((movement) => {
      if (!this.isActive()) return;
      const now = performance.now();
      if (now - this.lastPickMs < PICK_THROTTLE_MS) return;
      this.lastPickMs = now;
      const isSat = parseEntityNoradId(this.viewer.scene.pick(movement.endPosition)?.id) !== null;
      canvas.style.cursor = isSat ? "pointer" : "";
    }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);

    const onLost = (event) => {
      event.preventDefault();
      console.warn("VOYAGER: WebGL context lost.");
      this.onNotice("3D graphics context interrupted. Waiting for browser recovery…");
    };
    const onRestored = () => {
      console.info("VOYAGER: WebGL context restored.");
      this.onClearNotice();
      this.requestRender();
    };
    canvas.addEventListener("webglcontextlost", onLost, false);
    canvas.addEventListener("webglcontextrestored", onRestored, false);
    this.cleanups.push(() => {
      canvas.removeEventListener("webglcontextlost", onLost, false);
      canvas.removeEventListener("webglcontextrestored", onRestored, false);
    });
  }

  _bindResizeObserver() {
    if (typeof ResizeObserver === "undefined") return;
    this.resizeObserver = new ResizeObserver(() => {
      if (this.resizeRafId !== null) return;
      this.resizeRafId = requestAnimationFrame(() => {
        this.resizeRafId = null;
        if (this.isActive()) {
          this.viewer.resize();
          this.requestRender();
        }
      });
    });
    this.resizeObserver.observe(this.container);
  }

  isActive() {
    return Boolean(!this.destroyed && this.viewer && !this.viewer.isDestroyed());
  }

  requestRender() {
    if (this.isActive()) this.viewer.scene.requestRender();
  }

  setPaused(paused) {
    if (!this.isActive()) return;
    this.viewer.useDefaultRenderLoop = !paused;
    if (!paused) {
      this.syncSunLighting(true);
      this.viewer.resize();
      this.requestRender();
    }
  }

  syncSunLighting(force = false) {
    if (!this.isActive()) return;
    const nowMs = Date.now();
    if (!force && nowMs - this.lastLightingSyncMs < LIGHTING_SYNC_INTERVAL_MS) return;
    this.viewer.clock.currentTime = Cesium.JulianDate.now();
    this.lastLightingSyncMs = nowMs;
    this.requestRender();
  }

  setImageryMode(modeId) {
    this.imagery?.setMode(modeId);
  }

  setLightingEnabled(enabled) {
    this.imagery?.setLightingEnabled(enabled);
  }

  setSelectedSatellite(noradId, { category = "", orbitRegime = "LEO" } = {}) {
    this.selectedNoradId = noradId;
    this.selectedAccentColor = getCategoryStyle(category).color;
    this.tracks?.setAccentColor(this.selectedAccentColor);
    this.tracks?.clearAll();

    const selectedEntity = this.markers?.setSelected(noradId, orbitRegime) || null;
    if (this.isActive() && this.isTracking) {
      this.viewer.trackedEntity = selectedEntity || undefined;
    }
    this.requestRender();
  }

  upsertSatellitePosition({
    noradId,
    label,
    category = "",
    orbitRegime = "",
    latitude,
    longitude,
    altitudeKm,
    timeUtc = "",
    timestampMs = null,
    appendTrail = false
  }) {
    if (!this.isActive() || noradId === null) return null;
    const cartesian = Cesium.Cartesian3.fromDegrees(longitude, latitude, altitudeKm * 1000);
    const rec = this.markers.upsert({ noradId, label, category, orbitRegime, cartesian, altitudeKm });

    if (noradId === this.selectedNoradId) {
      this.tracks.updateNadir(longitude, latitude, cartesian);
      if (appendTrail) {
        this.tracks.appendTrailSample({ position: cartesian, timeUtc, timestampMs });
      }
    }

    this.syncSunLighting(false);
    this.requestRender();
    return rec;
  }

  setOrbitPath(orbitData, accentColor = this.selectedAccentColor) {
    this.tracks?.setOrbitPath(orbitData, accentColor);
    this.requestRender();
  }

  setTrailHistory(points, accentColor = this.selectedAccentColor) {
    this.tracks?.setTrailHistory(points, accentColor);
    this.requestRender();
  }

  setOrbitVisible(visible) {
    this.tracks?.setOrbitVisible(visible);
    this.requestRender();
  }

  setTrailVisible(visible) {
    this.tracks?.setTrailVisible(visible);
    this.requestRender();
  }

  setGroundTrackVisible(visible) {
    this.tracks?.setGroundTrackVisible(visible);
    this.requestRender();
  }

  setLabelsVisible(visible) {
    this.markers?.setLabelsVisible(visible);
    this.requestRender();
  }

  setAllSatellitesVisible(visible) {
    this.markers?.setAllVisible(visible);
    this.requestRender();
  }

  hasSelectedEntity() {
    return Boolean(this.markers?.hasSelected());
  }

  setTracking(active) {
    if (!this.isActive()) return false;
    if (!active) {
      this.viewer.trackedEntity = undefined;
      this.isTracking = false;
      this.onTrackingChange(false);
      this.requestRender();
      return false;
    }
    const entity = this.markers.refreshSelectedViewFrom();
    if (!entity) return false;
    this.viewer.trackedEntity = entity;
    this.isTracking = true;
    this.onTrackingChange(true);
    this.requestRender();
    return true;
  }

  focusOnPosition({ longitude, latitude, orbitRegime = "LEO", altitudeKm = null }) {
    if (!this.isActive()) return;
    if (this.isTracking) {
      this.setTracking(true);
      return;
    }
    const profile = getCameraProfileForRegime(orbitRegime, altitudeKm);
    this.viewer.camera.flyTo({
      destination: Cesium.Cartesian3.fromDegrees(longitude, latitude, profile.flyHeightMeters),
      duration: prefersReducedMotion() ? 0 : 1.4
    });
    this.requestRender();
  }

  resetView() {
    if (!this.isActive()) return;
    this.viewer.trackedEntity = undefined;
    this.isTracking = false;
    this.onTrackingChange(false);
    const view = computeTerminatorViewpoint(new Date());
    this.viewer.camera.flyTo({
      destination: Cesium.Cartesian3.fromDegrees(view.longitude, view.latitude, view.heightMeters),
      duration: prefersReducedMotion() ? 0 : 1.7
    });
    this.requestRender();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.resizeRafId !== null) cancelAnimationFrame(this.resizeRafId);
    this.resizeObserver?.disconnect();
    this.eventHandler?.destroy();
    while (this.cleanups.length > 0) {
      try {
        this.cleanups.pop()?.();
      } catch {
        // Ignore teardown errors.
      }
    }
    if (this.viewer && !this.viewer.isDestroyed()) {
      this.viewer.destroy();
    }
    this.markers?.clear();
    this.viewer = null;
  }
}
