// Upgraded CesiumJS 3D Earth & orbital visualization controller.
// Uses bundled NaturalEarthII + verified public-domain NASA GIBS (Blue Marble, VIIRS
// night lights, VIIRS NOAA-20 true-color clouds) + optional OpenStreetMap. No private tokens.

import * as Cesium from "cesium";
import {
  NIGHT_LIGHTS_MAX_LEVEL,
  NIGHT_LIGHTS_URL,
  getCameraProfileForRegime,
  getCategoryStyle,
  getImageryMode
} from "./config.js";
import { computeTerminatorViewpoint, isDuplicateSample, shouldResetTrail } from "./telemetry.js";

const LIGHTING_SYNC_INTERVAL_MS = 60_000;
const GROUND_TRACK_ALTITUDE_METERS = 1500;
const PICK_THROTTLE_MS = 60;
const RETICLE_CACHE = new Map();

function prefersReducedMotion() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function getSelectedReticleIcon(hexColor) {
  const key = hexColor || "#8AEBFF";
  if (RETICLE_CACHE.has(key)) return RETICLE_CACHE.get(key);

  const size = 64;
  const half = size / 2;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");

  if (ctx) {
    // Soft restrained halo
    const grad = ctx.createRadialGradient(half, half, 4, half, half, 24);
    grad.addColorStop(0, `${key}88`);
    grad.addColorStop(0.55, `${key}22`);
    grad.addColorStop(1, `${key}00`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(half, half, 24, 0, Math.PI * 2);
    ctx.fill();

    // Outer targeting ring
    ctx.strokeStyle = `${key}B8`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(half, half, 17, 0, Math.PI * 2);
    ctx.stroke();

    // Four crisp crosshair ticks
    ctx.strokeStyle = key;
    ctx.lineWidth = 2;
    const ticks = [
      [half, 6, half, 12],
      [half, size - 12, half, size - 6],
      [6, half, 12, half],
      [size - 12, half, size - 6, half]
    ];
    for (const [x1, y1, x2, y2] of ticks) {
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }

    // Crisp core dot with dark outline
    ctx.fillStyle = "#04070E";
    ctx.beginPath();
    ctx.arc(half, half, 7.2, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#FFFFFF";
    ctx.beginPath();
    ctx.arc(half, half, 5.2, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = key;
    ctx.beginPath();
    ctx.arc(half, half, 3.6, 0, Math.PI * 2);
    ctx.fill();
  }

  const dataUrl = canvas.toDataURL("image/png");
  RETICLE_CACHE.set(key, dataUrl);
  return dataUrl;
}

function makeEntityId(noradId) {
  return `voyager-sat-${noradId}`;
}

function parseEntityNoradId(entity) {
  const id = typeof entity?.id === "string" ? entity.id : "";
  if (!id.startsWith("voyager-sat-")) return null;
  const num = Number.parseInt(id.slice("voyager-sat-".length), 10);
  return Number.isFinite(num) ? num : null;
}

export class CesiumGlobe {
  constructor(
    container,
    {
      initialImageryMode = "orbital",
      maxTrailPoints = 180,
      onSelectSatellite = () => {},
      onTrackingChange = () => {},
      onNotice = () => {},
      onClearNotice = () => {}
    } = {}
  ) {
    if (!container) {
      throw new Error('The Cesium container element ("cesiumContainer") was not found.');
    }

    this.container = container;
    this.maxTrailPoints = maxTrailPoints;
    this.onSelectSatellite = onSelectSatellite;
    this.onTrackingChange = onTrackingChange;
    this.onNotice = onNotice;
    this.onClearNotice = onClearNotice;

    this.selectedNoradId = null;
    this.selectedAccentColor = "#8AEBFF";
    this.selectedRegime = "LEO";
    this.showOrbit = true;
    this.showGroundTrack = true;
    this.showLabels = true;
    this.showAllSatellites = true;
    this.isTracking = false;
    this.imageryModeId = initialImageryMode;

    this.entities = new Map(); // noradId -> { entity, positionProp, viewFromProp, category, shortLabel, color }
    this.dayLayers = new Map(); // modeId -> Cesium.ImageryLayer
    this.nightLightsLayer = null;
    this.lastLightingSyncMs = 0;
    this.hadTileErrorInBatch = false;
    this.hasLoggedTileWarning = false;
    this.wasLoadingTiles = false;
    this.tileWarnedModes = new Set();

    this.liveTrailPositions = [];
    this.lastTrailSample = null;
    this.lastPickMs = 0;
    this.resizeObserver = null;
    this.resizeRafId = null;
    this.eventHandler = null;
    this.cleanups = [];
    this.destroyed = false;

    this._initViewer();
  }

  _initViewer() {
    // Attribution is displayed visibly and dynamically in the application footer.
    const creditContainer = document.createElement("div");

    const offlineBaseLayer = Cesium.ImageryLayer.fromProviderAsync(
      Cesium.TileMapServiceImageryProvider.fromUrl(
        Cesium.buildModuleUrl("Assets/Textures/NaturalEarthII"),
        { maximumLevel: 2 }
      )
    );

    const viewer = new Cesium.Viewer(this.container, {
      baseLayer: offlineBaseLayer,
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
        webgl: {
          alpha: false,
          antialias: true,
          powerPreference: "high-performance"
        }
      }
    });

    this.viewer = viewer;
    viewer.resolutionScale = Math.min(window.devicePixelRatio || 1, 2);

    const scene = viewer.scene;
    const globe = scene.globe;

    scene.backgroundColor = Cesium.Color.fromCssColorString("#03060C");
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

    globe.baseColor = Cesium.Color.fromCssColorString("#060D1A");
    globe.enableLighting = true;
    globe.dynamicAtmosphereLighting = true;
    globe.dynamicAtmosphereLightingFromSun = true;
    globe.showGroundAtmosphere = true;
    globe.atmosphereLightIntensity = 12.0;
    globe.nightFadeOutDistance = 500_000;
    globe.nightFadeInDistance = 2_500_000;
    globe.maximumScreenSpaceError = 1.5;
    globe.depthTestAgainstTerrain = false;

    const controller = scene.screenSpaceCameraController;
    controller.minimumZoomDistance = 200_000;
    controller.maximumZoomDistance = 160_000_000;
    controller.enableCollisionDetection = true;

    // Primitive collections for flicker-free, requestRenderMode-friendly lines.
    this.orbitCollection = scene.primitives.add(new Cesium.PolylineCollection());
    this.groundTrackCollection = scene.primitives.add(new Cesium.PolylineCollection());
    this.liveTrailCollection = scene.primitives.add(new Cesium.PolylineCollection());
    this.nadirCollection = scene.primitives.add(new Cesium.PolylineCollection());
    this.nadirPoints = scene.primitives.add(new Cesium.PointPrimitiveCollection());

    this.liveTrailPolyline = this.liveTrailCollection.add({
      positions: [],
      width: 2.0,
      show: false,
      material: Cesium.Material.fromType("Color", {
        color: Cesium.Color.fromCssColorString("#8AEBFF").withAlpha(0.45)
      })
    });

    this.nadirPolyline = this.nadirCollection.add({
      positions: [],
      width: 1.15,
      show: false,
      material: Cesium.Material.fromType("PolylineDash", {
        color: Cesium.Color.fromCssColorString("#8AEBFF").withAlpha(0.42),
        dashLength: 8
      })
    });

    this.nadirPoint = this.nadirPoints.add({
      position: Cesium.Cartesian3.ZERO,
      pixelSize: 4.5,
      color: Cesium.Color.fromCssColorString("#8AEBFF").withAlpha(0.85),
      outlineColor: Cesium.Color.fromCssColorString("#04070E"),
      outlineWidth: 1,
      show: false
    });

    this._setupNightLightsLayer();
    this.setImageryMode(this.imageryModeId);
    this.syncSunLighting(true);

    const initial = computeTerminatorViewpoint(new Date());
    viewer.camera.setView({
      destination: Cesium.Cartesian3.fromDegrees(
        initial.longitude,
        initial.latitude,
        initial.heightMeters
      )
    });

    const removeTileProgress = globe.tileLoadProgressEvent.addEventListener((remaining) => {
      if (remaining > 0) {
        if (!this.wasLoadingTiles) {
          this.wasLoadingTiles = true;
          this.hadTileErrorInBatch = false;
        }
        return;
      }
      if (this.wasLoadingTiles && !this.hadTileErrorInBatch && this.hasLoggedTileWarning) {
        this.hasLoggedTileWarning = false;
        this.onClearNotice();
      }
      this.wasLoadingTiles = false;
      this.requestRender();
    });
    this.cleanups.push(removeTileProgress);

    const removeTracked = viewer.trackedEntityChanged.addEventListener((entity) => {
      const selectedRecord = this.selectedNoradId !== null ? this.entities.get(this.selectedNoradId) : null;
      const nowTracking = Boolean(entity && selectedRecord && entity === selectedRecord.entity);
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

  _bindProviderError(provider, modeId, label) {
    const remove = provider.errorEvent.addEventListener(() => {
      this.hadTileErrorInBatch = true;
      if (!this.tileWarnedModes.has(modeId)) {
        this.tileWarnedModes.add(modeId);
        console.warn(`VOYAGER: ${label} tiles could not be loaded; falling back to bundled Natural Earth II.`);
      }
      if (!this.hasLoggedTileWarning) {
        this.hasLoggedTileWarning = true;
        this.onNotice(`${label} imagery is temporarily unavailable. Showing bundled Natural Earth II.`);
      }
    });
    this.cleanups.push(remove);
  }

  _setupNightLightsLayer() {
    const provider = new Cesium.UrlTemplateImageryProvider({
      url: NIGHT_LIGHTS_URL,
      minimumLevel: 0,
      maximumLevel: NIGHT_LIGHTS_MAX_LEVEL,
      credit: "NASA GIBS / VIIRS City Lights 2012"
    });
    this._bindProviderError(provider, "night", "NASA VIIRS night lights");
    const layer = new Cesium.ImageryLayer(provider, {
      dayAlpha: 0.0,
      nightAlpha: 0.95,
      brightness: 1.45,
      contrast: 1.12,
      gamma: 0.95,
      show: true
    });
    this.viewer.imageryLayers.add(layer);
    this.nightLightsLayer = layer;
  }

  _getOrCreateDayLayer(mode) {
    const existing = this.dayLayers.get(mode.id);
    if (existing) return existing;

    const provider = new Cesium.UrlTemplateImageryProvider({
      url: mode.dayUrl,
      minimumLevel: 0,
      maximumLevel: mode.dayMaxLevel,
      credit: mode.attributionText
    });
    this._bindProviderError(provider, mode.id, mode.label);

    const layer = new Cesium.ImageryLayer(provider, {
      alpha: 1.0,
      brightness: mode.id === "map" ? 0.92 : 1.05,
      contrast: mode.id === "clouds" ? 1.06 : 1.04,
      show: false
    });

    // Insert beneath the night-lights overlay so city lights sit on top of the dark hemisphere.
    const insertIndex = this.nightLightsLayer
      ? this.viewer.imageryLayers.indexOf(this.nightLightsLayer)
      : undefined;
    this.viewer.imageryLayers.add(layer, insertIndex);
    this.dayLayers.set(mode.id, layer);
    return layer;
  }

  setImageryMode(modeId) {
    if (!this.isActive()) return;
    const mode = getImageryMode(modeId);
    this.imageryModeId = mode.id;

    this._getOrCreateDayLayer(mode);
    for (const [id, layer] of this.dayLayers.entries()) {
      layer.show = id === mode.id;
    }

    if (this.nightLightsLayer) {
      this.nightLightsLayer.show = mode.useNightLights;
      this.viewer.imageryLayers.raiseToTop(this.nightLightsLayer);
    }

    this.viewer.scene.globe.enableLighting = mode.enableLighting;
    if (this.viewer.scene.skyAtmosphere) {
      this.viewer.scene.skyAtmosphere.show = true;
    }
    this.requestRender();
  }

  _bindCanvasEvents() {
    const canvas = this.viewer.scene.canvas;
    const handler = new Cesium.ScreenSpaceEventHandler(canvas);
    this.eventHandler = handler;

    handler.setInputAction((movement) => {
      if (!this.isActive()) return;
      const picked = this.viewer.scene.pick(movement.position);
      const noradId = parseEntityNoradId(picked?.id);
      if (noradId !== null && noradId !== this.selectedNoradId) {
        this.onSelectSatellite(noradId);
      }
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

    handler.setInputAction((movement) => {
      if (!this.isActive()) return;
      const now = performance.now();
      if (now - this.lastPickMs < PICK_THROTTLE_MS) return;
      this.lastPickMs = now;
      const picked = this.viewer.scene.pick(movement.endPosition);
      const isSat = parseEntityNoradId(picked?.id) !== null;
      canvas.style.cursor = isSat ? "pointer" : "";
    }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);

    const onContextLost = (event) => {
      event.preventDefault();
      console.warn("VOYAGER: WebGL context lost.");
      this.onNotice("3D graphics context interrupted. Waiting for browser recovery...");
    };
    const onContextRestored = () => {
      console.info("VOYAGER: WebGL context restored.");
      this.onClearNotice();
      this.requestRender();
    };
    canvas.addEventListener("webglcontextlost", onContextLost, false);
    canvas.addEventListener("webglcontextrestored", onContextRestored, false);
    this.cleanups.push(() => {
      canvas.removeEventListener("webglcontextlost", onContextLost, false);
      canvas.removeEventListener("webglcontextrestored", onContextRestored, false);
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
    if (this.isActive()) {
      this.viewer.scene.requestRender();
    }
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

  setSelectedSatellite(noradId, { category = "", orbitRegime = "LEO" } = {}) {
    this.selectedNoradId = noradId;
    this.selectedRegime = orbitRegime || "LEO";
    this.selectedAccentColor = getCategoryStyle(category).color;

    // Reset transient local trail & nadir when switching spacecraft.
    this.liveTrailPositions.length = 0;
    this.lastTrailSample = null;
    if (this.liveTrailPolyline) this.liveTrailPolyline.show = false;
    if (this.nadirPolyline) this.nadirPolyline.show = false;
    if (this.nadirPoint) this.nadirPoint.show = false;
    this.clearOrbitPath();

    for (const [id, rec] of this.entities.entries()) {
      this._applyMarkerStyle(rec, id === noradId);
    }

    if (this.isActive()) {
      const selectedRec = this.entities.get(noradId);
      if (this.isTracking && selectedRec) {
        this.viewer.trackedEntity = selectedRec.entity;
      } else if (!selectedRec && this.isTracking) {
        this.viewer.trackedEntity = undefined;
      }
      this.requestRender();
    }
  }

  _applyMarkerStyle(rec, isSelected) {
    const color = Cesium.Color.fromCssColorString(rec.color);
    const entity = rec.entity;
    entity.show = isSelected || this.showAllSatellites;

    if (entity.billboard) {
      entity.billboard.show = isSelected;
      if (isSelected) {
        entity.billboard.image = getSelectedReticleIcon(rec.color);
      }
    }
    if (entity.point) {
      entity.point.show = !isSelected;
      entity.point.color = color;
    }
    if (entity.label) {
      entity.label.show = isSelected || (this.showLabels && this.showAllSatellites);
      entity.label.font = isSelected
        ? '600 12px "Archivo", "Segoe UI", sans-serif'
        : '500 10.5px "Archivo", "Segoe UI", sans-serif';
      entity.label.fillColor = isSelected
        ? Cesium.Color.fromCssColorString("#F1F5F9")
        : Cesium.Color.fromCssColorString("#CBD5E1");
      entity.label.showBackground = isSelected;
      entity.label.pixelOffset = isSelected
        ? new Cesium.Cartesian2(0, -20)
        : new Cesium.Cartesian2(0, -11);
      entity.label.disableDepthTestDistance = isSelected ? Number.POSITIVE_INFINITY : 0;
    }

    if (isSelected) {
      const profile = getCameraProfileForRegime(rec.orbitRegime || this.selectedRegime, rec.altitudeKm);
      rec.viewFromProp.setValue(new Cesium.Cartesian3(...profile.trackOffset));
    }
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
    const colorHex = getCategoryStyle(category).color;
    const isSelected = noradId === this.selectedNoradId;
    let rec = this.entities.get(noradId);

    if (!rec) {
      const positionProp = new Cesium.ConstantPositionProperty(cartesian);
      const profile = getCameraProfileForRegime(orbitRegime || this.selectedRegime, altitudeKm);
      const viewFromProp = new Cesium.ConstantProperty(
        new Cesium.Cartesian3(...profile.trackOffset)
      );

      const entity = this.viewer.entities.add({
        id: makeEntityId(noradId),
        name: label,
        position: positionProp,
        viewFrom: viewFromProp,
        billboard: {
          image: getSelectedReticleIcon(colorHex),
          width: 30,
          height: 30,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          show: isSelected
        },
        point: {
          pixelSize: 7,
          color: Cesium.Color.fromCssColorString(colorHex),
          outlineColor: Cesium.Color.fromCssColorString("#04070E"),
          outlineWidth: 1.5,
          disableDepthTestDistance: 0,
          show: !isSelected
        },
        label: {
          text: label,
          font: '500 10.5px "Archivo", "Segoe UI", sans-serif',
          fillColor: Cesium.Color.fromCssColorString("#CBD5E1"),
          outlineColor: Cesium.Color.fromCssColorString("#04070E"),
          outlineWidth: 2.5,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          backgroundColor: Cesium.Color.fromCssColorString("rgba(4, 7, 14, 0.78)"),
          backgroundPadding: new Cesium.Cartesian2(6, 3),
          verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
          pixelOffset: new Cesium.Cartesian2(0, -11),
          show: isSelected || (this.showLabels && this.showAllSatellites)
        }
      });

      rec = {
        entity,
        positionProp,
        viewFromProp,
        category,
        orbitRegime,
        altitudeKm,
        shortLabel: label,
        color: colorHex
      };
      this.entities.set(noradId, rec);
      this._applyMarkerStyle(rec, isSelected);
    } else {
      rec.positionProp.setValue(cartesian);
      rec.altitudeKm = altitudeKm;
      if (orbitRegime) rec.orbitRegime = orbitRegime;
      if (category && category !== rec.category) {
        rec.category = category;
        rec.color = colorHex;
        this._applyMarkerStyle(rec, isSelected);
      }
      if (label && rec.shortLabel !== label) {
        rec.shortLabel = label;
        rec.entity.name = label;
        if (rec.entity.label) rec.entity.label.text = label;
      }
    }

    if (isSelected) {
      this._updateNadir(longitude, latitude, cartesian);
      if (appendTrail) {
        this._appendLiveTrail({ position: cartesian, timeUtc, timestampMs });
      }
    }

    this.syncSunLighting(false);
    this.requestRender();
    return rec;
  }

  _updateNadir(longitude, latitude, satCartesian) {
    if (!this.nadirPolyline || !this.nadirPoint) return;
    const surface = Cesium.Cartesian3.fromDegrees(
      longitude,
      latitude,
      GROUND_TRACK_ALTITUDE_METERS
    );
    const accent = Cesium.Color.fromCssColorString(this.selectedAccentColor);
    this.nadirPolyline.positions = [satCartesian, surface];
    this.nadirPolyline.material.uniforms.color = accent.withAlpha(0.42);
    this.nadirPolyline.show = this.showGroundTrack;

    this.nadirPoint.position = surface;
    this.nadirPoint.color = accent.withAlpha(0.88);
    this.nadirPoint.show = this.showGroundTrack;
  }

  _appendLiveTrail(sample) {
    if (isDuplicateSample(this.lastTrailSample, sample)) return;
    if (shouldResetTrail(this.lastTrailSample, sample)) {
      this.liveTrailPositions.length = 0;
    }
    this.liveTrailPositions.push(Cesium.Cartesian3.clone(sample.position));
    if (this.liveTrailPositions.length > this.maxTrailPoints) {
      this.liveTrailPositions.shift();
    }
    this.lastTrailSample = sample;

    if (this.liveTrailPolyline) {
      const accent = Cesium.Color.fromCssColorString(this.selectedAccentColor);
      this.liveTrailPolyline.material.uniforms.color = accent.withAlpha(0.42);
      if (this.liveTrailPositions.length >= 2) {
        this.liveTrailPolyline.positions = this.liveTrailPositions.slice();
        this.liveTrailPolyline.show = this.showOrbit && this.orbitCollection.length === 0;
      } else {
        this.liveTrailPolyline.show = false;
      }
    }
  }

  clearOrbitPath() {
    if (!this.isActive()) return;
    this.orbitCollection.removeAll();
    this.groundTrackCollection.removeAll();
    if (this.liveTrailPolyline) {
      this.liveTrailPolyline.show = this.showOrbit && this.liveTrailPositions.length >= 2;
    }
    this.requestRender();
  }

  setOrbitPath(orbitData, accentColor = this.selectedAccentColor) {
    if (!this.isActive()) return;
    this.orbitCollection.removeAll();
    this.groundTrackCollection.removeAll();

    if (!orbitData || !Array.isArray(orbitData.points) || orbitData.points.length < 2) {
      if (this.liveTrailPolyline) {
        this.liveTrailPolyline.show = this.showOrbit && this.liveTrailPositions.length >= 2;
      }
      this.requestRender();
      return;
    }

    const baseColor = Cesium.Color.fromCssColorString(accentColor || "#8AEBFF");
    const pastPositions = [];
    const futurePositions = [];

    for (const pt of orbitData.points) {
      if (
        !Number.isFinite(pt.longitude) ||
        !Number.isFinite(pt.latitude) ||
        !Number.isFinite(pt.altitude_km)
      ) {
        continue;
      }
      const c = Cesium.Cartesian3.fromDegrees(pt.longitude, pt.latitude, pt.altitude_km * 1000);
      if (pt.is_future) {
        if (pastPositions.length > 0 && futurePositions.length === 0) {
          pastPositions.push(c);
        }
        futurePositions.push(c);
      } else {
        pastPositions.push(c);
      }
    }

    if (pastPositions.length >= 2) {
      this.orbitCollection.add({
        positions: pastPositions,
        width: 1.75,
        show: this.showOrbit,
        material: Cesium.Material.fromType("Color", {
          color: baseColor.withAlpha(0.32)
        })
      });
    }

    if (futurePositions.length >= 2) {
      this.orbitCollection.add({
        positions: futurePositions,
        width: 2.5,
        show: this.showOrbit,
        material: Cesium.Material.fromType("PolylineGlow", {
          glowPower: 0.14,
          color: baseColor.withAlpha(0.88)
        })
      });
    }

    if (Array.isArray(orbitData.ground_track_segments)) {
      for (const seg of orbitData.ground_track_segments) {
        if (!Array.isArray(seg) || seg.length < 2) continue;
        const coords = [];
        for (const pair of seg) {
          if (!Array.isArray(pair) || pair.length < 2) continue;
          const lon = Number(pair[0]);
          const lat = Number(pair[1]);
          if (Number.isFinite(lon) && Number.isFinite(lat)) {
            coords.push(lon, lat, GROUND_TRACK_ALTITUDE_METERS);
          }
        }
        if (coords.length >= 6) {
          this.groundTrackCollection.add({
            positions: Cesium.Cartesian3.fromDegreesArrayHeights(coords),
            width: 1.5,
            show: this.showGroundTrack,
            material: Cesium.Material.fromType("PolylineDash", {
              color: baseColor.withAlpha(0.5),
              dashLength: 10
            })
          });
        }
      }
    }

    if (this.liveTrailPolyline) {
      this.liveTrailPolyline.show = false;
    }
    this.requestRender();
  }

  setOrbitVisible(visible) {
    this.showOrbit = Boolean(visible);
    if (!this.isActive()) return;
    for (let i = 0; i < this.orbitCollection.length; i += 1) {
      this.orbitCollection.get(i).show = this.showOrbit;
    }
    if (this.liveTrailPolyline) {
      this.liveTrailPolyline.show =
        this.showOrbit && this.orbitCollection.length === 0 && this.liveTrailPositions.length >= 2;
    }
    this.requestRender();
  }

  setGroundTrackVisible(visible) {
    this.showGroundTrack = Boolean(visible);
    if (!this.isActive()) return;
    for (let i = 0; i < this.groundTrackCollection.length; i += 1) {
      this.groundTrackCollection.get(i).show = this.showGroundTrack;
    }
    const hasSelected = this.selectedNoradId !== null && this.entities.has(this.selectedNoradId);
    if (this.nadirPolyline) this.nadirPolyline.show = this.showGroundTrack && hasSelected;
    if (this.nadirPoint) this.nadirPoint.show = this.showGroundTrack && hasSelected;
    this.requestRender();
  }

  setLabelsVisible(visible) {
    this.showLabels = Boolean(visible);
    if (!this.isActive()) return;
    for (const [id, rec] of this.entities.entries()) {
      const isSelected = id === this.selectedNoradId;
      if (rec.entity.label) {
        rec.entity.label.show = isSelected || (this.showLabels && this.showAllSatellites);
      }
    }
    this.requestRender();
  }

  setAllSatellitesVisible(visible) {
    this.showAllSatellites = Boolean(visible);
    if (!this.isActive()) return;
    for (const [id, rec] of this.entities.entries()) {
      this._applyMarkerStyle(rec, id === this.selectedNoradId);
    }
    this.requestRender();
  }

  hasSelectedEntity() {
    return this.selectedNoradId !== null && this.entities.has(this.selectedNoradId);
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
    const rec = this.selectedNoradId !== null ? this.entities.get(this.selectedNoradId) : null;
    if (!rec) return false;
    this._applyMarkerStyle(rec, true);
    this.viewer.trackedEntity = rec.entity;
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
      duration: prefersReducedMotion() ? 0 : 1.5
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
      duration: prefersReducedMotion() ? 0 : 1.8
    });
    this.requestRender();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;

    if (this.resizeRafId !== null) {
      cancelAnimationFrame(this.resizeRafId);
      this.resizeRafId = null;
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.eventHandler) {
      this.eventHandler.destroy();
      this.eventHandler = null;
    }
    while (this.cleanups.length > 0) {
      const fn = this.cleanups.pop();
      try {
        fn?.();
      } catch {
        // Ignore teardown errors.
      }
    }
    if (this.viewer && !this.viewer.isDestroyed()) {
      this.viewer.destroy();
    }
    this.entities.clear();
    this.dayLayers.clear();
    this.viewer = null;
  }
}
