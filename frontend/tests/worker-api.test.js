import assert from "node:assert/strict";
import test from "node:test";

import { GP_SNAPSHOT_URL, clearGpCacheForTests } from "../worker/gpStore.js";
import worker, { handleApiRequest } from "../worker/index.js";
import { clearTrailsForTests } from "../worker/trailStore.js";

const SAMPLE_SNAPSHOT = {
  fetched_at_utc: new Date().toISOString(),
  source: "CelesTrak GP",
  records: {
    "25544": {
      OBJECT_NAME: "ISS (ZARYA)",
      OBJECT_ID: "1998-067A",
      EPOCH: "2026-12-19T03:01:34.896576",
      MEAN_MOTION: 15.49890214,
      ECCENTRICITY: 0.0005112,
      INCLINATION: 51.6317,
      RA_OF_ASC_NODE: 112.4125,
      ARG_OF_PERICENTER: 84.1912,
      MEAN_ANOMALY: 275.9411,
      EPHEMERIS_TYPE: 0,
      CLASSIFICATION_TYPE: "U",
      NORAD_CAT_ID: 25544,
      ELEMENT_SET_NO: 999,
      REV_AT_EPOCH: 48712,
      BSTAR: 0.0001421,
      MEAN_MOTION_DOT: 0.00007812,
      MEAN_MOTION_DDOT: 0
    },
    "51850": {
      OBJECT_NAME: "GOES 18",
      OBJECT_ID: "2022-021A",
      EPOCH: "2026-12-19T02:10:00.000000",
      MEAN_MOTION: 1.00271234,
      ECCENTRICITY: 0.0001204,
      INCLINATION: 0.0482,
      RA_OF_ASC_NODE: 75.112,
      ARG_OF_PERICENTER: 192.441,
      MEAN_ANOMALY: 14.882,
      EPHEMERIS_TYPE: 0,
      CLASSIFICATION_TYPE: "U",
      NORAD_CAT_ID: 51850,
      ELEMENT_SET_NO: 999,
      REV_AT_EPOCH: 1412,
      BSTAR: 0,
      MEAN_MOTION_DOT: 0.00000012,
      MEAN_MOTION_DDOT: 0
    }
  }
};

function makeMockFetch({ shouldFail = false } = {}) {
  let calls = 0;
  let lastUrl = null;
  const fetchImpl = async (url) => {
    calls += 1;
    lastUrl = String(url);
    if (shouldFail) {
      return new Response("Service Unavailable", { status: 503 });
    }
    return new Response(JSON.stringify(SAMPLE_SNAPSHOT), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };
  return { fetchImpl, getCalls: () => calls, getLastUrl: () => lastUrl };
}

test("Worker serves catalog, search ranking, health, and delegates non-API paths to ASSETS", async () => {
  clearGpCacheForTests();
  clearTrailsForTests();

  const healthRes = await handleApiRequest(new Request("https://voyager.example/api/health"));
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, "Healthy");
  assert.equal(health.catalog_count, 12);

  const listRes = await handleApiRequest(
    new Request("https://voyager.example/api/satellites?q=Hubble")
  );
  assert.equal(listRes.status, 200);
  const list = await listRes.json();
  assert.equal(list.satellites[0].norad_id, 20580);

  const assetRes = await worker.fetch(
    new Request("https://voyager.example/favicon.svg"),
    { ASSETS: { fetch: async () => new Response("<svg/>", { status: 200 }) } },
    null
  );
  assert.equal(assetRes.status, 200);
  assert.equal(await assetRes.text(), "<svg/>");
});

test("Worker ingests GP snapshot in 1 request and propagates SGP4/SDP4 positions, orbit paths, passes, trails, and legacy ISS", async () => {
  clearGpCacheForTests();
  clearTrailsForTests();
  const mock = makeMockFetch();

  const posRes = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/25544/position?record_trail=true"),
    {},
    null,
    { fetchImpl: mock.fetchImpl, useBundledFallback: false }
  );
  assert.equal(posRes.status, 200);
  const pos = await posRes.json();
  assert.equal(pos.norad_id, 25544);
  assert.equal(pos.propagation_model, "SGP4");
  assert.equal(pos.is_measured_telemetry, false);
  assert.ok(pos.altitude_km > 350 && pos.altitude_km < 500);
  assert.equal(mock.getCalls(), 1);
  assert.equal(mock.getLastUrl(), GP_SNAPSHOT_URL);

  // Subsequent endpoints and other satellites in the snapshot reuse the isolate cache with 0 extra fetches.
  const orbRes = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/25544/orbital-data"),
    {},
    null,
    { fetchImpl: mock.fetchImpl, useBundledFallback: false }
  );
  assert.equal(orbRes.status, 200);
  const orb = await orbRes.json();
  assert.ok(orb.derived_parameters.orbital_period_minutes > 90);
  assert.equal(mock.getCalls(), 1);

  const pathRes = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/25544/orbit?include_past_minutes=15"),
    {},
    null,
    { fetchImpl: mock.fetchImpl, useBundledFallback: false }
  );
  assert.equal(pathRes.status, 200);
  const orbitPath = await pathRes.json();
  assert.ok(orbitPath.point_count >= 90);
  assert.ok(orbitPath.ground_track_segments.length >= 1);

  const passRes = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/25544/passes?lat=22.57&lon=88.36&days=1&max_passes=3"),
    {},
    null,
    { fetchImpl: mock.fetchImpl, useBundledFallback: false }
  );
  assert.equal(passRes.status, 200);
  const passes = await passRes.json();
  assert.equal(passes.norad_id, 25544);
  assert.ok(Array.isArray(passes.passes));

  const trailRes = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/25544/trail"),
    {},
    null,
    { fetchImpl: mock.fetchImpl, useBundledFallback: false }
  );
  const trail = await trailRes.json();
  assert.equal(trail.point_count, 1);

  // Batch + deep-space SDP4 (GOES-18) + legacy ISS — still only 1 upstream snapshot call total!
  const batchRes = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/positions?ids=25544,51850"),
    {},
    null,
    { fetchImpl: mock.fetchImpl, useBundledFallback: false }
  );
  const batch = await batchRes.json();
  assert.equal(batch.returned_count, 2);
  const goes = batch.positions.find((p) => p.norad_id === 51850);
  assert.equal(goes.propagation_model, "SDP4");
  assert.ok(goes.altitude_km > 35000);
  assert.equal(mock.getCalls(), 1);

  const legacyRes = await handleApiRequest(
    new Request("https://voyager.example/api/satellite/iss"),
    {},
    null,
    { fetchImpl: mock.fetchImpl, useBundledFallback: false }
  );
  assert.equal(legacyRes.status, 200);
  assert.equal(mock.getCalls(), 1);
});

test("Worker falls back cleanly to bundled 12-satellite gpSnapshot.json when upstream fails, and returns 503 when fallback is disabled", async () => {
  clearGpCacheForTests();
  const failing = makeMockFetch({ shouldFail: true });

  // Production default (useBundledFallback: true): all 12 cataloged satellites succeed immediately
  const batchFallbackRes = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/positions"),
    {},
    null,
    { fetchImpl: failing.fetchImpl }
  );
  assert.equal(batchFallbackRes.status, 200);
  const batchFallback = await batchFallbackRes.json();
  assert.equal(batchFallback.returned_count, 12);
  assert.equal(batchFallback.error_count, 0);
  assert.equal(failing.getCalls(), 1);

  // Input validation & cold outage when bundled fallback is explicitly disabled
  clearGpCacheForTests();
  const unregistered = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/99999/position")
  );
  assert.equal(unregistered.status, 404);

  const invalidId = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/0/position")
  );
  assert.equal(invalidId.status, 422);

  const outage = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/25544/position"),
    {},
    null,
    { fetchImpl: failing.fetchImpl, useBundledFallback: false }
  );
  assert.equal(outage.status, 503);
  assert.equal(outage.headers.get("Retry-After"), "30");
});
