// Pure parsing, validation, formatting, freshness, and trail utilities for VOYAGER SAT TRACKER.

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

export function formatSignedFixed(value, decimals = 1, suffix = "") {
  const number = parseNumber(value);
  if (number === null) return "---";
  return `${number.toFixed(decimals)}${suffix}`;
}

export function formatAgeHours(hours) {
  const value = parseNumber(hours);
  if (value === null) return "---";
  const abs = Math.abs(value);
  const prefix = value < -0.05 ? "in " : "";
  const suffix = value < -0.05 ? "" : " ago";
  if (abs < 1) {
    return `${prefix}${Math.max(1, Math.round(abs * 60))}m${suffix}`;
  }
  if (abs < 48) {
    return `${prefix}${abs.toFixed(1)}h${suffix}`;
  }
  return `${prefix}${(abs / 24).toFixed(1)}d${suffix}`;
}

export function formatCacheAge(seconds) {
  const value = parseNumber(seconds);
  if (value === null || value < 0) return "---";
  if (value < 60) return `${Math.round(value)}s ago`;
  if (value < 3600) return `${Math.round(value / 60)}m ago`;
  return `${(value / 3600).toFixed(1)}h ago`;
}

export function parseUtcDate(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  let input = String(value).trim();
  if (!input) return null;

  // CelesTrak GP EPOCH timestamps are UTC without a trailing "Z".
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
  const minutes = 1440 / value;
  return `${minutes.toFixed(2)} min`;
}

export function formatPeriodMinutes(minutes) {
  const value = parseNumber(minutes);
  if (value === null || value <= 0) return "---";
  if (value >= 180) {
    const hrs = Math.floor(value / 60);
    const mins = Math.round(value % 60);
    return `${hrs}h ${String(mins).padStart(2, "0")}m`;
  }
  return `${value.toFixed(2)} min`;
}

/**
 * Computes an approximate terminator-framing initial camera longitude/latitude
 * so the opening view displays both sunlit Earth and night-side city lights.
 */
export function computeTerminatorViewpoint(date = new Date()) {
  const utcHours =
    date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  const subSolarLon = (12 - utcHours) * 15;
  let lon = subSolarLon + 36;
  lon = ((((lon + 180) % 360) + 360) % 360) - 180;
  return { latitude: 18, longitude: lon, heightMeters: 21_500_000 };
}

export function validatePositionPayload(data) {
  if (!data || typeof data !== "object") {
    throw new Error("The satellite position response is empty or invalid.");
  }

  const latitude = parseNumber(data.latitude);
  const longitude = parseNumber(data.longitude);
  const altitudeKm = parseNumber(data.altitude_km);

  if (latitude === null || longitude === null || altitudeKm === null) {
    throw new Error("The satellite position response contains missing or invalid coordinates.");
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

  const freshness = data.data_freshness && typeof data.data_freshness === "object"
    ? data.data_freshness
    : null;
  const timestampDate = parseUtcDate(data.time_utc);
  const noradId = parseNumber(data.norad_id);
  let speedKmS = parseNumber(data.speed_km_s);
  if (speedKmS === null && Array.isArray(data.velocity) && data.velocity.length === 3) {
    const vx = parseNumber(data.velocity[0]);
    const vy = parseNumber(data.velocity[1]);
    const vz = parseNumber(data.velocity[2]);
    if (vx !== null && vy !== null && vz !== null) {
      speedKmS = Math.hypot(vx, vy, vz);
    }
  }
  const cacheStale = freshness ? Boolean(freshness.cache_stale) : Boolean(data.data_stale);
  const elementStatus =
    freshness && typeof freshness.element_status === "string"
      ? freshness.element_status
      : "fresh";
  const warnings = Array.isArray(data.warnings)
    ? data.warnings.filter((w) => typeof w === "string" && w.trim())
    : typeof data.warning === "string" && data.warning.trim()
      ? [data.warning.trim()]
      : [];

  return {
    noradId: noradId !== null ? Math.trunc(noradId) : null,
    satellite:
      typeof data.satellite === "string" && data.satellite.trim()
        ? data.satellite.trim()
        : "UNKNOWN",
    displayName:
      typeof data.display_name === "string" && data.display_name.trim()
        ? data.display_name.trim()
        : null,
    category: typeof data.category === "string" ? data.category : null,
    latitude,
    longitude,
    altitudeKm,
    speedKmS,
    propagationModel:
      typeof data.propagation_model === "string" ? data.propagation_model : "SGP4",
    referenceFrame:
      typeof data.reference_frame === "string" ? data.reference_frame : "ITRS / WGS-84",
    timeUtc: typeof data.time_utc === "string" ? data.time_utc : "",
    calculatedAtUtc:
      typeof data.calculated_at_utc === "string" ? data.calculated_at_utc : data.time_utc || "",
    timestampMs: timestampDate ? timestampDate.getTime() : null,
    isMeasuredTelemetry: data.is_measured_telemetry === true,
    isStale: cacheStale,
    elementStatus,
    cacheAgeSeconds: freshness
      ? parseNumber(freshness.cache_age_seconds)
      : parseNumber(data.data_age_seconds),
    epochUtc: freshness && typeof freshness.epoch_utc === "string" ? freshness.epoch_utc : null,
    epochAgeHours: freshness ? parseNumber(freshness.epoch_age_hours) : null,
    recommendedUpdateIntervalSeconds: parseNumber(data.recommended_update_interval_seconds),
    warning: warnings[0] || null,
    warnings,
    disclaimer:
      typeof data.disclaimer === "string" && data.disclaimer.trim()
        ? data.disclaimer.trim()
        : "Propagated model position from CelesTrak GP orbital elements; not measured telemetry."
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

export function filterCatalogLocally(satellites, { query = "", category = "" } = {}) {
  if (!Array.isArray(satellites)) return [];
  const needle = String(query || "").trim().toLowerCase();
  const cat = String(category || "").trim().toLowerCase();

  const ranked = [];
  for (let i = 0; i < satellites.length; i += 1) {
    const sat = satellites[i];
    if (cat && String(sat.category || "").toLowerCase() !== cat) continue;
    if (!needle) {
      ranked.push({ rank: 0, index: i, sat });
      continue;
    }
    const primary = [
      String(sat.norad_id ?? ""),
      sat.name || "",
      sat.catalog_name || "",
      sat.short_name || "",
      sat.cospar_id || "",
      ...(Array.isArray(sat.aliases) ? sat.aliases : [])
    ].map((v) => v.toLowerCase());

    let rank = null;
    if (primary.some((v) => v === needle)) {
      rank = 0;
    } else if (primary.some((v) => v.includes(needle))) {
      rank = 1;
    } else {
      const secondary = [
        sat.operator || "",
        sat.category || "",
        sat.orbit_regime || "",
        sat.mission_description || ""
      ].map((v) => v.toLowerCase());
      if (secondary.some((v) => v.includes(needle))) {
        rank = 2;
      }
    }
    if (rank !== null) ranked.push({ rank, index: i, sat });
  }

  if (needle) {
    ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  }
  return ranked.map((item) => item.sat);
}

/**
 * Normalizes a legacy `/satellite/iss/metadata` payload into a catalog record
 * without inventing unsupported fields.
 */
export function normalizeLegacyMetadata(data) {
  if (!data || typeof data !== "object") {
    throw new Error("Legacy ISS metadata response is empty or invalid.");
  }
  const noradId = parseNumber(data.norad_id) ?? 25544;
  const orbitRaw = typeof data.orbit_type === "string" ? data.orbit_type : "";
  const regimeMatch = orbitRaw.match(/\(([A-Z]{2,4})\)/);
  const orbitRegime = regimeMatch ? regimeMatch[1] : formatOrbitClass(orbitRaw) || "LEO";
  const parts = [];
  if (data.orbit_type) parts.push(`Orbit: ${data.orbit_type}.`);
  if (data.position_method) parts.push(`Propagated via ${data.position_method}.`);
  if (data.launch_vehicle) parts.push(`Launched aboard ${data.launch_vehicle}.`);

  return {
    name: data.name || "International Space Station",
    catalog_name: "ISS (ZARYA)",
    short_name: data.short_name || "ISS",
    norad_id: Math.trunc(noradId),
    cospar_id: data.cospar_id || null,
    category: "space_station",
    category_label: "Space Stations",
    orbit_regime: orbitRegime,
    operator: data.operator || null,
    launch_date: data.launch_date || null,
    mission_description:
      parts.join(" ") || "Tracked via the legacy ISS-only backend endpoint.",
    orbital_data_source: data.tracking_source
      ? `${data.tracking_source} GP`
      : "CelesTrak GP",
    celestrak_group: null,
    tracking_status: String(data.status || "active").toLowerCase(),
    recommended_update_interval_seconds: 5,
    aliases: ["ISS", "ZARYA"],
    registered: true
  };
}
