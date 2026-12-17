import assert from "node:assert/strict";
import test from "node:test";

import {
  computeBackoffDelay,
  formatDegrees,
  formatEpoch,
  formatLaunchDate,
  formatOrbitClass,
  formatOrbitalPeriod,
  isDuplicateSample,
  normalizeApiBaseUrl,
  parseNumber,
  parsePositiveInt,
  shouldResetTrail,
  validatePositionPayload
} from "../src/telemetry.js";

test("formatEpoch treats naive CelesTrak ISO timestamps as UTC (no local-timezone shift)", () => {
  assert.equal(formatEpoch("2026-12-17T06:12:34.123456"), "2026-12-17 06:12:34 UTC");
  assert.equal(formatEpoch("2026-12-17T06:12:34Z"), "2026-12-17 06:12:34 UTC");
  assert.equal(formatEpoch("2026-12-17T11:42:34+05:30"), "2026-12-17 06:12:34 UTC");
  assert.equal(formatEpoch(""), "---");
  assert.equal(formatEpoch(null), "---");
  assert.equal(formatEpoch("not-a-date"), "not-a-date");
});

test("formatLaunchDate formats valid dates in UTC and guards invalid input", () => {
  assert.equal(formatLaunchDate("1998-11-20"), "20 NOV 1998");
  assert.equal(formatLaunchDate("invalid"), "invalid");
  assert.equal(formatLaunchDate(null), "---");
});

test("parseNumber and formatting helpers reject non-finite and invalid values", () => {
  assert.equal(parseNumber(42.5), 42.5);
  assert.equal(parseNumber(" 51.64 "), 51.64);
  assert.equal(parseNumber("51.64deg"), null);
  assert.equal(parseNumber(""), null);
  assert.equal(parseNumber(null), null);
  assert.equal(parseNumber(Number.NaN), null);
  assert.equal(parseNumber(Number.POSITIVE_INFINITY), null);

  assert.equal(formatDegrees(-12.34567, "N", "S"), "12.3457° S");
  assert.equal(formatDegrees(0, "E", "W"), "0.0000° E");
  assert.equal(formatDegrees(-0, "E", "W"), "0.0000° E");
  assert.equal(formatDegrees("bad", "N", "S"), "---");

  assert.equal(formatOrbitClass("Low Earth Orbit (LEO)"), "Low Earth Orbit");
  assert.equal(formatOrbitClass(""), null);

  assert.equal(formatOrbitalPeriod(15.5), "92.90 min");
  assert.equal(formatOrbitalPeriod(0), null);
  assert.equal(formatOrbitalPeriod(-1), null);
});

test("normalizeApiBaseUrl and parsePositiveInt enforce safe defaults", () => {
  assert.equal(normalizeApiBaseUrl("http://localhost:8000///"), "http://localhost:8000");
  assert.equal(normalizeApiBaseUrl("https://api.example.com/"), "https://api.example.com");
  assert.equal(normalizeApiBaseUrl("/api/"), "/api");
  assert.equal(normalizeApiBaseUrl("javascript:alert(1)"), "http://127.0.0.1:8000");
  assert.equal(normalizeApiBaseUrl("   "), "http://127.0.0.1:8000");

  assert.equal(parsePositiveInt("10000", 5000, 1000), 10000);
  assert.equal(parsePositiveInt("500", 5000, 1000), 5000);
  assert.equal(parsePositiveInt("abc", 5000, 1000), 5000);
});

test("validatePositionPayload validates coordinate ranges and stale metadata", () => {
  const valid = validatePositionPayload({
    satellite: "ISS (ZARYA)",
    latitude: 28.5,
    longitude: -80.6,
    altitude_km: 420.4,
    time_utc: "2026-12-17T12:00:00+00:00",
    data_stale: true,
    warning: "Using cached data"
  });
  assert.equal(valid.satellite, "ISS (ZARYA)");
  assert.equal(valid.isStale, true);
  assert.equal(valid.warning, "Using cached data");
  assert.equal(valid.timestampMs, Date.parse("2026-12-17T12:00:00Z"));

  assert.throws(() => validatePositionPayload({ latitude: 95, longitude: 0, altitude_km: 420 }));
  assert.throws(() => validatePositionPayload({ latitude: 0, longitude: -181, altitude_km: 420 }));
  assert.throws(() => validatePositionPayload({ latitude: 0, longitude: 0, altitude_km: -50 }));
  assert.throws(() => validatePositionPayload({ latitude: null, longitude: 0, altitude_km: 420 }));
});

test("trail helpers deduplicate samples and reset across large time or distance gaps", () => {
  const s1 = { position: { x: 0, y: 0, z: 6_800_000 }, timeUtc: "2026-12-17T12:00:00Z", timestampMs: 1_000_000 };
  const s1Dup = { position: { x: 0, y: 0, z: 6_800_000 }, timeUtc: "2026-12-17T12:00:00Z", timestampMs: 1_000_000 };
  const s2Normal = { position: { x: 38_000, y: 0, z: 6_800_000 }, timeUtc: "2026-12-17T12:00:05Z", timestampMs: 1_005_000 };
  const s3LongGap = { position: { x: 40_000, y: 0, z: 6_800_000 }, timeUtc: "2026-12-17T12:05:00Z", timestampMs: 1_300_000 };
  const s4FarJump = { position: { x: 2_000_000, y: 0, z: 6_800_000 }, timeUtc: "2026-12-17T12:00:10Z", timestampMs: 1_010_000 };

  assert.equal(isDuplicateSample(s1, s1Dup), true);
  assert.equal(isDuplicateSample(s1, s2Normal), false);
  assert.equal(shouldResetTrail(s1, s2Normal), false);
  assert.equal(shouldResetTrail(s1, s3LongGap), true);
  assert.equal(shouldResetTrail(s1, s4FarJump), true);
});

test("computeBackoffDelay grows exponentially and caps cleanly", () => {
  assert.equal(computeBackoffDelay(5000, 0, 60_000), 5000);
  assert.equal(computeBackoffDelay(5000, 1, 60_000), 5000);
  assert.equal(computeBackoffDelay(5000, 2, 60_000), 10_000);
  assert.equal(computeBackoffDelay(5000, 3, 60_000), 20_000);
  assert.equal(computeBackoffDelay(5000, 10, 60_000), 60_000);
});
