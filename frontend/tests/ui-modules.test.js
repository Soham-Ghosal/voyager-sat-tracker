import assert from "node:assert/strict";
import test from "node:test";

import { createVoyagerApi } from "../src/api.js";
import {
  IMAGERY_MODES,
  getCameraProfileForRegime,
  getCategoryStyle,
  getImageryMode,
  loadConfig
} from "../src/config.js";
import { projectEquirectangular, renderGroundTrackSvg } from "../src/groundTrackSvg.js";
import {
  computeTerminatorViewpoint,
  filterCatalogLocally,
  formatAgeHours,
  formatCacheAge,
  formatPeriodMinutes,
  validatePositionPayload
} from "../src/telemetry.js";

test("config loads validated defaults, imagery modes, and regime camera profiles", () => {
  const cfg = loadConfig({ VITE_API_BASE_URL: "https://voyager.example/", VITE_FLEET_REFRESH_MS: "20000" });
  assert.equal(cfg.apiBaseUrl, "https://voyager.example");
  assert.equal(cfg.fleetRefreshMs, 20000);
  assert.equal(cfg.defaultNoradId, 25544);

  assert.equal(IMAGERY_MODES.length, 3);
  assert.equal(getImageryMode("orbital").useNightLights, true);
  assert.equal(getImageryMode("map").useNightLights, false);
  assert.equal(getImageryMode("unknown").id, "orbital");

  assert.ok(getCameraProfileForRegime("GEO").flyHeightMeters > getCameraProfileForRegime("MEO").flyHeightMeters);
  assert.ok(getCameraProfileForRegime("MEO").flyHeightMeters > getCameraProfileForRegime("LEO").flyHeightMeters);
  assert.equal(getCategoryStyle("space_telescope").label, "Telescopes");
  assert.equal(getCategoryStyle("unknown").label, "Other");
});

test("loadConfig refuses localhost fallback on public production hosts and flags mixed content", () => {
  const publicMissing = loadConfig(
    { PROD: true },
    { hostname: "voyager.pages.dev", protocol: "https:" }
  );
  assert.equal(publicMissing.isApiConfigured, false);
  assert.equal(publicMissing.apiBaseUrl, null);

  const localPreview = loadConfig(
    { PROD: true },
    { hostname: "127.0.0.1", protocol: "http:" }
  );
  assert.equal(localPreview.isApiConfigured, true);
  assert.equal(localPreview.apiBaseUrl, "http://127.0.0.1:8000");

  const mixed = loadConfig(
    { PROD: true, VITE_API_BASE_URL: "http://api.example.com" },
    { hostname: "voyager.pages.dev", protocol: "https:" }
  );
  assert.equal(mixed.isMixedContent, true);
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

  const byHubble = filterCatalogLocally(catalog, { query: "Hubble" });
  assert.deepEqual(byHubble.map((s) => s.norad_id), [20580, 42915]);

  const byCategory = filterCatalogLocally(catalog, { category: "communications" });
  assert.deepEqual(byCategory.map((s) => s.norad_id), [42915]);

  const byId = filterCatalogLocally(catalog, { query: "20580" });
  assert.deepEqual(byId.map((s) => s.norad_id), [20580]);
});

test("validatePositionPayload parses v2.0 multi-satellite data_freshness and speed", () => {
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
  assert.equal(parsed.cacheAgeSeconds, 120.5);
  assert.equal(parsed.isMeasuredTelemetry, false);
  assert.equal(parsed.recommendedUpdateIntervalSeconds, 5);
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

test("renderGroundTrackSvg plots antimeridian-split segments and marker cleanly", () => {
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
    accentColor: "#8AEBFF",
    showTrack: true
  });
  assert.equal((svg.match(/<polyline /g) || []).length, 2);
  assert.equal((svg.match(/<circle /g) || []).length, 2);

  const hidden = renderGroundTrackSvg({
    segments: [[[0, 0], [10, 10]]],
    position: { longitude: 5, latitude: 5 },
    showTrack: false
  });
  assert.equal((hidden.match(/<polyline /g) || []).length, 0);
});

test("createVoyagerApi builds expected multi-satellite endpoint URLs", async () => {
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

  assert.equal(seen[0], "http://127.0.0.1:8000/satellites?q=Hubble&category=space_telescope&limit=20");
  assert.equal(seen[1], "http://127.0.0.1:8000/satellites/20580/position?record_trail=true");
  assert.equal(seen[2], "http://127.0.0.1:8000/satellites/20580/orbit?include_past_minutes=15");
  assert.equal(seen[3], "http://127.0.0.1:8000/satellites/positions?ids=25544%2C20580");
});
