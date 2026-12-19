import assert from "node:assert/strict";
import test from "node:test";

import { clearGpCacheForTests } from "../worker/gpStore.js";
import worker, { handleApiRequest } from "../worker/index.js";
import { clearTrailsForTests } from "../worker/trailStore.js";

const SAMPLE_GP = {
  25544: [
    {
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
    }
  ],
  51850: [
    {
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
  ]
};

function makeMockFetch({ shouldFail = false } = {}) {
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    if (shouldFail) {
      return new Response("Service Unavailable", { status: 503 });
    }
    const m = String(url).match(/CATNR=(\d+)/);
    const id = m ? Number(m[1]) : 0;
    if (SAMPLE_GP[id]) {
      return new Response(JSON.stringify(SAMPLE_GP[id]), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response("No GP data found", { status: 200 });
  };
  return { fetchImpl, getCalls: () => calls };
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

test("Worker propagates SGP4/SDP4 positions, orbital data, orbit paths, passes, trails, and legacy ISS", async () => {
  clearGpCacheForTests();
  clearTrailsForTests();
  const mock = makeMockFetch();

  const posRes = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/25544/position?record_trail=true"),
    {},
    null,
    { fetchImpl: mock.fetchImpl }
  );
  assert.equal(posRes.status, 200);
  const pos = await posRes.json();
  assert.equal(pos.norad_id, 25544);
  assert.equal(pos.propagation_model, "SGP4");
  assert.equal(pos.is_measured_telemetry, false);
  assert.ok(pos.altitude_km > 350 && pos.altitude_km < 500);
  assert.equal(mock.getCalls(), 1);

  // Subsequent endpoints reuse the 2-hour cache without hitting CelesTrak again.
  const orbRes = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/25544/orbital-data"),
    {},
    null,
    { fetchImpl: mock.fetchImpl }
  );
  assert.equal(orbRes.status, 200);
  const orb = await orbRes.json();
  assert.ok(orb.derived_parameters.orbital_period_minutes > 90);
  assert.equal(mock.getCalls(), 1);

  const pathRes = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/25544/orbit?include_past_minutes=15"),
    {},
    null,
    { fetchImpl: mock.fetchImpl }
  );
  assert.equal(pathRes.status, 200);
  const orbitPath = await pathRes.json();
  assert.ok(orbitPath.point_count >= 90);
  assert.ok(orbitPath.ground_track_segments.length >= 1);

  const passRes = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/25544/passes?lat=22.57&lon=88.36&days=1&max_passes=3"),
    {},
    null,
    { fetchImpl: mock.fetchImpl }
  );
  assert.equal(passRes.status, 200);
  const passes = await passRes.json();
  assert.equal(passes.norad_id, 25544);
  assert.ok(Array.isArray(passes.passes));

  const trailRes = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/25544/trail"),
    {},
    null,
    { fetchImpl: mock.fetchImpl }
  );
  const trail = await trailRes.json();
  assert.equal(trail.point_count, 1);

  // Batch + deep-space SDP4 (GOES-18) + legacy ISS
  const batchRes = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/positions?ids=25544,51850"),
    {},
    null,
    { fetchImpl: mock.fetchImpl }
  );
  const batch = await batchRes.json();
  assert.equal(batch.returned_count, 2);
  const goes = batch.positions.find((p) => p.norad_id === 51850);
  assert.equal(goes.propagation_model, "SDP4");
  assert.ok(goes.altitude_km > 35000);
  assert.equal(mock.getCalls(), 2);

  const legacyRes = await handleApiRequest(
    new Request("https://voyager.example/api/satellite/iss"),
    {},
    null,
    { fetchImpl: mock.fetchImpl }
  );
  assert.equal(legacyRes.status, 200);
  assert.equal(mock.getCalls(), 2);
});

test("Worker validates invalid inputs (404/422) and returns 503 with Retry-After during cold CelesTrak outage", async () => {
  clearGpCacheForTests();

  const unregistered = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/99999/position")
  );
  assert.equal(unregistered.status, 404);

  const invalidId = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/0/position")
  );
  assert.equal(invalidId.status, 422);

  const failing = makeMockFetch({ shouldFail: true });
  const outage = await handleApiRequest(
    new Request("https://voyager.example/api/satellites/25544/position"),
    {},
    null,
    { fetchImpl: failing.fetchImpl }
  );
  assert.equal(outage.status, 503);
  assert.equal(outage.headers.get("Retry-After"), "30");
});
