import assert from "node:assert/strict";
import test from "node:test";

import { ApiError, createVoyagerApi } from "../src/api.js";
import { derivePositionStatus, mapPositionError } from "../src/syncStatus.js";
import {
  IMAGERY_MODES,
  getCameraProfileForRegime,
  getCategoryStyle,
  getCompleteGibsDateCandidates,
  getImageryMode,
  loadConfig
} from "../src/config.js";
import { createInitialState, createStore } from "../src/state.js";
import {
  computeTerminatorViewpoint,
  filterCatalogLocally,
  formatAgeHours,
  formatCacheAge,
  formatPeriodMinutes,
  normalizeLegacyMetadata,
  validatePositionPayload
} from "../src/telemetry.js";
import {
  projectEquirectangular,
  renderAltitudeGaugeSvg,
  renderGroundTrackSvg
} from "../src/visuals/plots.js";

test("config loads validated defaults, imagery modes, and regime camera profiles", () => {
  const cfg = loadConfig({ VITE_API_BASE_URL: "https://voyager.example/", VITE_FLEET_REFRESH_MS: "20000" });
  assert.equal(cfg.apiBaseUrl, "https://voyager.example");
  assert.equal(cfg.fleetRefreshMs, 20000);
  assert.equal(cfg.defaultNoradId, 25544);

  assert.equal(IMAGERY_MODES.length, 3);
  assert.equal(getImageryMode("orbital").useNightLights, true);
  assert.equal(getImageryMode("clouds").underlayModeId, "orbital");
  assert.equal(getImageryMode("clouds").useCompleteDailyDate, true);
  assert.ok(getImageryMode("clouds").transparentBlackThreshold > 0);
  assert.equal(getImageryMode("map").useNightLights, false);
  assert.equal(getImageryMode("unknown").id, "orbital");

  // 30h latency offset ensures the latest fully scanned UTC day is chosen, never today's partial swath.
  assert.deepEqual(getCompleteGibsDateCandidates(new Date("2026-12-17T19:26:00Z")), [
    "2026-12-16",
    "2026-12-15",
    "default"
  ]);
  assert.deepEqual(getCompleteGibsDateCandidates(new Date("2026-12-18T03:00:00Z")), [
    "2026-12-16",
    "2026-12-15",
    "default"
  ]);

  assert.ok(getCameraProfileForRegime("GEO").flyHeightMeters > getCameraProfileForRegime("MEO").flyHeightMeters);
  assert.ok(getCameraProfileForRegime("MEO").flyHeightMeters > getCameraProfileForRegime("LEO").flyHeightMeters);
  assert.equal(getCategoryStyle("space_station").color, "#6CE5FF");
  assert.equal(getCategoryStyle("space_telescope").label, "Telescopes");
  assert.equal(getCategoryStyle("unknown").label, "Other");
});

test("loadConfig defaults deployed builds to same-origin /api (never localhost) and flags mixed content", () => {
  const publicDefault = loadConfig(
    { PROD: true },
    { hostname: "voyager-sat-tracker.workers.dev", protocol: "https:" }
  );
  assert.equal(publicDefault.isApiConfigured, true);
  assert.equal(publicDefault.apiBaseUrl, "/api");
  assert.equal(publicDefault.isMixedContent, false);

  const localPreview = loadConfig(
    { PROD: true },
    { hostname: "127.0.0.1", protocol: "http:" }
  );
  assert.equal(localPreview.isApiConfigured, true);
  assert.equal(localPreview.apiBaseUrl, "http://127.0.0.1:8000");

  const retiredRailway = loadConfig(
    { PROD: true, VITE_API_BASE_URL: "https://voyager-api-production.up.railway.app" },
    { hostname: "voyager-sat-tracker.ghosalm816.workers.dev", protocol: "https:" }
  );
  assert.equal(retiredRailway.apiBaseUrl, "/api");

  const mixed = loadConfig(
    { PROD: true, VITE_API_BASE_URL: "http://api.example.com" },
    { hostname: "voyager-sat-tracker.workers.dev", protocol: "https:" }
  );
  assert.equal(mixed.isMixedContent, true);
});

test("reactive store emits changed keys and ignores no-op updates", () => {
  const cfg = loadConfig({});
  const store = createStore(createInitialState(cfg, { defaultLeftOpen: false }));
  assert.equal(store.get().leftOpen, false);
  assert.equal(store.get().showTrail, true);

  const events = [];
  const unsubscribe = store.subscribe((state, _prev, keys) => {
    events.push({ keys, showTrail: state.showTrail });
  });

  assert.equal(store.set({ showTrail: true }), false);
  assert.equal(events.length, 0);

  assert.equal(store.set({ showTrail: false, leftOpen: true }), true);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].keys, ["showTrail", "leftOpen"]);
  assert.equal(store.get().showTrail, false);

  unsubscribe();
  store.set({ showTrail: true });
  assert.equal(events.length, 1);
});

test("filterCatalogLocally ranks exact and alias matches ahead of description mentions", () => {
  const catalog = [
    {
      norad_id: 42915,
      name: "TDRS-13",
      short_name: "TDRS-13",
      category: "communications",
      orbit_regime: "GSO",
      mission_description: "Relays data for Hubble and ISS."
    },
    {
      norad_id: 20580,
      name: "Hubble Space Telescope",
      short_name: "HST",
      category: "space_telescope",
      orbit_regime: "LEO",
      aliases: ["Hubble"],
      mission_description: "Optical observatory."
    }
  ];

  assert.deepEqual(filterCatalogLocally(catalog, { query: "Hubble" }).map((s) => s.norad_id), [20580, 42915]);
  assert.deepEqual(filterCatalogLocally(catalog, { category: "communications" }).map((s) => s.norad_id), [42915]);
  assert.deepEqual(filterCatalogLocally(catalog, { query: "20580" }).map((s) => s.norad_id), [20580]);
});

test("validatePositionPayload parses v2.0 freshness and legacy velocity magnitude", () => {
  const parsed = validatePositionPayload({
    norad_id: 25544,
    satellite: "ISS (ZARYA)",
    display_name: "International Space Station",
    category: "space_station",
    is_measured_telemetry: false,
    propagation_model: "SGP4",
    latitude: 19.76,
    longitude: -75.82,
    altitude_km: 412.7,
    speed_km_s: 7.6612,
    time_utc: "2026-12-17T18:00:00+00:00",
    recommended_update_interval_seconds: 5,
    data_freshness: {
      cache_stale: false,
      cache_age_seconds: 120.5,
      epoch_utc: "2026-12-17T09:14:42+00:00",
      epoch_age_hours: 8.76,
      element_status: "fresh"
    },
    warnings: []
  });

  assert.equal(parsed.noradId, 25544);
  assert.equal(parsed.speedKmS, 7.6612);
  assert.equal(parsed.elementStatus, "fresh");
  assert.equal(parsed.isMeasuredTelemetry, false);

  const legacy = validatePositionPayload({
    norad_id: 25544,
    satellite: "ISS (ZARYA)",
    latitude: 10,
    longitude: 20,
    altitude_km: 420,
    velocity: [3, 4, 0],
    time_utc: "2026-12-17T18:00:00+00:00"
  });
  assert.equal(legacy.speedKmS, 5);
});

test("formatting helpers and terminator viewpoint stay within valid bounds", () => {
  assert.equal(formatPeriodMinutes(92.91), "92.91 min");
  assert.equal(formatPeriodMinutes(1436.1), "23h 56m");
  assert.equal(formatPeriodMinutes(0), "---");
  assert.equal(formatAgeHours(0.5), "30m ago");
  assert.equal(formatAgeHours(12.34), "12.3h ago");
  assert.equal(formatAgeHours(72), "3.0d ago");
  assert.equal(formatCacheAge(45), "45s ago");
  assert.equal(formatCacheAge(180), "3m ago");

  const vp = computeTerminatorViewpoint(new Date("2026-12-17T18:00:00Z"));
  assert.ok(vp.longitude >= -180 && vp.longitude <= 180);
  assert.ok(vp.latitude >= -90 && vp.latitude <= 90);
});

test("SVG plots render antimeridian-split ground track and logarithmic altitude gauge", () => {
  const center = projectEquirectangular(0, 0);
  const west = projectEquirectangular(-180, 0);
  const east = projectEquirectangular(180, 0);
  assert.ok(west.x < center.x && center.x < east.x);

  const svg = renderGroundTrackSvg({
    segments: [
      [[170, 10], [179, 12]],
      [[-179, 12], [-170, 14]]
    ],
    position: { longitude: 175, latitude: 11 },
    accentColor: "#6CE5FF",
    showTrack: true
  });
  assert.equal((svg.match(/<polyline /g) || []).length, 2);
  assert.equal((svg.match(/<circle /g) || []).length, 2);
  assert.equal(svg.includes("JetBrains Mono"), true);
  assert.equal(svg.includes("Spline Sans"), false);

  const hidden = renderGroundTrackSvg({
    segments: [[[0, 0], [10, 10]]],
    position: { longitude: 5, latitude: 5 },
    showTrack: false
  });
  assert.equal((hidden.match(/<polyline /g) || []).length, 0);

  const gaugeIss = renderAltitudeGaugeSvg(420.5, "#6CE5FF");
  assert.match(gaugeIss, /LEO/);
  assert.match(gaugeIss, /MEO/);
  assert.match(gaugeIss, /GEO/);
  assert.equal((gaugeIss.match(/<circle /g) || []).length, 1);

  const gaugeEmpty = renderAltitudeGaugeSvg(null, "#6CE5FF");
  assert.equal((gaugeEmpty.match(/<circle /g) || []).length, 0);
});

test("createVoyagerApi builds endpoint URLs and falls back to legacy ISS only on HTTP 404", async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const api = createVoyagerApi({ baseUrl: "http://127.0.0.1:8000", fetchImpl });
  await api.getSatellites({ query: "Hubble", category: "space_telescope", limit: 20 });
  await api.getPosition(20580, { recordTrail: true });
  await api.getOrbitPath(20580, { includePastMinutes: 15 });
  await api.getBatchPositions({ ids: [25544, 20580] });
  await api.getTrail(25544, { limit: 60 });

  assert.equal(seen[0], "http://127.0.0.1:8000/satellites?q=Hubble&category=space_telescope&limit=20");
  assert.equal(seen[1], "http://127.0.0.1:8000/satellites/20580/position?record_trail=true");
  assert.equal(seen[2], "http://127.0.0.1:8000/satellites/20580/orbit?include_past_minutes=15");
  assert.equal(seen[3], "http://127.0.0.1:8000/satellites/positions?ids=25544%2C20580");
  assert.equal(seen[4], "http://127.0.0.1:8000/satellites/25544/trail?limit=60");

  const legacyFetch = async (url) => {
    if (url.includes("/satellites")) {
      return new Response(JSON.stringify({ detail: "Not Found" }), { status: 404 });
    }
    if (url.endsWith("/satellite/iss/metadata")) {
      return new Response(
        JSON.stringify({
          name: "International Space Station",
          short_name: "ISS",
          norad_id: 25544,
          cospar_id: "1998-067A",
          orbit_type: "Low Earth Orbit (LEO)",
          operator: "NASA, Roscosmos",
          tracking_source: "CelesTrak",
          status: "Active"
        }),
        { status: 200 }
      );
    }
    return new Response("unexpected", { status: 500 });
  };
  const legacyApi = createVoyagerApi({ baseUrl: "http://127.0.0.1:8000", fetchImpl: legacyFetch });
  const loaded = await legacyApi.loadCatalogOrFallback();
  assert.equal(loaded.mode, "legacy-iss");
  assert.equal(loaded.satellites.length, 1);
  assert.equal(loaded.satellites[0].norad_id, 25544);
  assert.equal(loaded.satellites[0].orbit_regime, "LEO");
  assert.equal(normalizeLegacyMetadata({ norad_id: 25544 }).cospar_id, null);

  // Non-404 errors (e.g., 503) must propagate rather than silently switching to legacy mode.
  const failingApi = createVoyagerApi({
    baseUrl: "http://127.0.0.1:8000",
    fetchImpl: async () => new Response(JSON.stringify({ detail: "Service unavailable" }), { status: 503 })
  });
  await assert.rejects(() => failingApi.loadCatalogOrFallback(), (err) => err.status === 503);
});

test("syncStatus classifies position freshness and API errors accurately", () => {
  assert.equal(
    derivePositionStatus({ isStale: false, elementStatus: "fresh", propagationModel: "SGP4" }).telemetryLabel,
    "PROPAGATED"
  );
  assert.equal(
    derivePositionStatus({ isStale: false, elementStatus: "aging", propagationModel: "SGP4" }).telemetryLabel,
    "AGING GP"
  );
  assert.equal(
    derivePositionStatus({ isStale: false, elementStatus: "stale", propagationModel: "SDP4" }).telemetryLabel,
    "STALE GP"
  );
  assert.equal(
    derivePositionStatus({ isStale: true, elementStatus: "fresh", propagationModel: "SGP4" }).telemetryLabel,
    "CACHED"
  );

  const net = mapPositionError(new ApiError("offline", { isNetworkError: true }), { hasValidPosition: true });
  assert.equal(net.isOffline, true);
  assert.equal(net.patch.telemetryLabel, "OFFLINE");
  assert.match(net.patch.feedbackMsg, /last calculated position/i);

  assert.equal(
    mapPositionError(new ApiError("slow down", { status: 429 })).patch.telemetryLabel,
    "RATE LIMIT"
  );
  assert.equal(
    mapPositionError(new ApiError("upstream down", { status: 503 })).patch.telemetryLabel,
    "UNAVAILABLE"
  );
  assert.equal(
    mapPositionError(new ApiError("bad", { status: 500 })).patch.telemetryLabel,
    "DEGRADED"
  );
});
