// Pure parsing, validation, formatting, and trail utilities for VOYAGER SAT TRACKER.

export const DEFAULT_API_BASE_URL = "http://127.0.0.1:8000";
export const DEFAULT_TRAIL_MAX_GAP_MS = 60_000;
export const DEFAULT_TRAIL_MAX_DISTANCE_METERS = 1_000_000;
export const MIN_ALTITUDE_KM = -10;
export const MAX_ALTITUDE_KM = 100_000;

const NAIVE_ISO_PATTERN = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

export function normalizeApiBaseUrl(rawUrl, fallback = DEFAULT_API_BASE_URL) {
  if (typeof rawUrl !== "string") return fallback;
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return fallback;

  if (
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("/")
  ) {
    return trimmed;
  }
  return fallback;
}

export function parsePositiveInt(rawValue, fallback, minimum = 1000) {
  if (rawValue === null || rawValue === undefined || rawValue === "") {
    return fallback;
  }
  const parsed = Number.parseInt(String(rawValue).trim(), 10);
  if (!Number.isFinite(parsed) || parsed < minimum) {
    return fallback;
  }
  return parsed;
}

export function parseNumber(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function formatDegrees(value, positiveDirection, negativeDirection, decimals = 4) {
  const number = parseNumber(value);
  if (number === null) return "---";

  const normalized = Math.abs(number) < 1e-12 ? 0 : number;
  const direction = normalized < 0 ? negativeDirection : positiveDirection;
  return `${Math.abs(normalized).toFixed(decimals)}° ${direction}`;
}

export function parseUtcDate(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  let input = String(value).trim();
  if (!input) return null;

  // CelesTrak GP EPOCH timestamps are UTC without a trailing "Z" (e.g. "2026-12-17T06:12:34.123456").
  // Without "Z", JavaScript interprets ISO date-time strings in the browser's local timezone.
  if (NAIVE_ISO_PATTERN.test(input)) {
    input = `${input.replace(" ", "T")}Z`;
  }

  const date = new Date(input);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatEpoch(value) {
  if (value === null || value === undefined || value === "") return "---";

  const date = parseUtcDate(value);
  if (!date) return String(value).trim() || "---";

  return `${date.toISOString().replace("T", " ").slice(0, 19)} UTC`;
}

export function formatLaunchDate(value) {
  if (value === null || value === undefined || value === "") return "---";

  const raw = String(value).trim();
  const isoCandidate = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00Z` : raw;
  const date = parseUtcDate(isoCandidate);
  if (!date) return raw || "---";

  return date
    .toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      timeZone: "UTC"
    })
    .toUpperCase();
}

export function formatOrbitClass(orbitType) {
  if (typeof orbitType !== "string" || !orbitType.trim()) return null;
  return orbitType.replace(/\s*\([^)]*\)/g, "").trim() || null;
}

export function formatOrbitalPeriod(meanMotion) {
  const value = parseNumber(meanMotion);
  if (value === null || value <= 0) return null;
  return `${(1440 / value).toFixed(2)} min`;
}

export function validatePositionPayload(data) {
  if (!data || typeof data !== "object") {
    throw new Error("The ISS position response is empty or invalid.");
  }

  const latitude = parseNumber(data.latitude);
  const longitude = parseNumber(data.longitude);
  const altitudeKm = parseNumber(data.altitude_km);

  if (latitude === null || longitude === null || altitudeKm === null) {
    throw new Error("The ISS position response contains missing or invalid coordinates.");
  }
  if (latitude < -90 || latitude > 90) {
    throw new Error(`Latitude out of range: ${latitude}.`);
  }
  if (longitude < -180 || longitude > 180) {
    throw new Error(`Longitude out of range: ${longitude}.`);
  }
  if (altitudeKm < MIN_ALTITUDE_KM || altitudeKm > MAX_ALTITUDE_KM) {
    throw new Error(`Altitude out of expected range: ${altitudeKm} km.`);
  }

  const timestampDate = parseUtcDate(data.time_utc);
  return {
    satellite:
      typeof data.satellite === "string" && data.satellite.trim()
        ? data.satellite.trim()
        : "ISS (ZARYA)",
    latitude,
    longitude,
    altitudeKm,
    timeUtc: typeof data.time_utc === "string" ? data.time_utc : "",
    timestampMs: timestampDate ? timestampDate.getTime() : null,
    isStale: Boolean(data.data_stale),
    warning: typeof data.warning === "string" && data.warning.trim() ? data.warning.trim() : null
  };
}

export function cartesianDistanceMeters(a, b) {
  if (!a || !b) return 0;
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function isDuplicateSample(previous, next) {
  if (!previous || !next) return false;
  if (previous.timeUtc && next.timeUtc && previous.timeUtc === next.timeUtc) {
    return true;
  }
  return cartesianDistanceMeters(previous.position, next.position) < 1;
}

export function shouldResetTrail(
  previous,
  next,
  {
    maxGapMs = DEFAULT_TRAIL_MAX_GAP_MS,
    maxDistanceMeters = DEFAULT_TRAIL_MAX_DISTANCE_METERS
  } = {}
) {
  if (!previous || !next) return false;

  if (previous.timestampMs !== null && next.timestampMs !== null) {
    const elapsedMs = next.timestampMs - previous.timestampMs;
    if (elapsedMs < 0 || elapsedMs > maxGapMs) {
      return true;
    }
  }

  return cartesianDistanceMeters(previous.position, next.position) > maxDistanceMeters;
}

export function computeBackoffDelay(baseMs, failureCount, maxMs = 60_000) {
  if (!Number.isFinite(failureCount) || failureCount <= 0) {
    return Math.min(baseMs, maxMs);
  }
  const exponent = Math.min(failureCount - 1, 5);
  return Math.min(baseMs * 2 ** exponent, maxMs);
}
