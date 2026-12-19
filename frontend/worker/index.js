// VOYAGER SAT TRACKER — Serverless Cloudflare Worker API (/api/*)
// Serves the full multi-satellite + legacy ISS API on Cloudflare Workers Free Tier
// while Static Assets serves the compiled CesiumJS SPA with zero Worker invocations.

import {
  CATALOG_RECORDS,
  ISS_NORAD_ID,
  MAX_NORAD_ID,
  MIN_NORAD_ID,
  VALID_CATEGORIES,
  VALID_STATUSES,
  getCategories,
  getSatelliteById,
  searchSatellites,
  serializeCatalogRecord
} from "./catalog.js";
import {
  FAILURE_RETRY_SECONDS,
  InvalidOrbitalDataError,
  SatelliteDataNotFoundError,
  UpstreamUnavailableError,
  fetchGpRecord,
  fetchGpRecordsBatch,
  getIsolateCacheStatus,
  getMultiSatelliteCacheSummary
} from "./gpStore.js";
import {
  MAX_ORBIT_DURATION_MINUTES,
  MAX_PASS_DAYS,
  PREDICTED_POSITION_DISCLAIMER,
  PropagationError,
  assessElementFreshness,
  buildFreshnessSummary,
  calculateSatellitePosition,
  computeOrbitPath,
  computeOrbitalParameters,
  parseUtcTimestamp,
  predictPasses
} from "./orbitalEngine.js";
import { getTrailPoints, recordTrailPosition } from "./trailStore.js";

const DEFAULT_UPDATE_INTERVAL_SEC = 5;
const MAX_BATCH_SATELLITES = 25;

class HttpError extends Error {
  constructor(status, detail, headers = {}) {
    super(detail);
    this.status = status;
    this.detail = detail;
    this.headers = headers;
  }
}

function buildCorsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return {};

  const reqOrigin = new URL(request.url).origin;
  const configured = String(env?.VOYAGER_CORS_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);

  if (origin === reqOrigin || configured.includes("*") || configured.includes(origin)) {
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Accept, Content-Type",
      "Access-Control-Expose-Headers": "X-Data-Stale, X-Data-Age-Seconds, X-Element-Status, Retry-After",
      Vary: "Origin"
    };
  }
  return { Vary: "Origin" };
}

function jsonResponse(payload, { status = 200, headers = {}, request, env } = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      ...buildCorsHeaders(request, env),
      ...headers
    }
  });
}

function parseIntParam(raw, name, { min = null, max = null, fallback = null } = {}) {
  if (raw === null || raw === undefined || raw === "") return fallback;
  if (!/^-?\d+$/.test(String(raw).trim())) {
    throw new HttpError(422, `Invalid integer parameter '${name}': '${raw}'.`);
  }
  const val = Number.parseInt(String(raw).trim(), 10);
  if ((min !== null && val < min) || (max !== null && val > max)) {
    throw new HttpError(422, `Parameter '${name}' (${val}) out of allowed range [${min ?? "-inf"}, ${max ?? "inf"}].`);
  }
  return val;
}

function parseFloatParam(raw, name, { min = null, max = null, exclusiveMin = false, fallback = null, required = false } = {}) {
  if (raw === null || raw === undefined || raw === "") {
    if (required) throw new HttpError(422, `Missing required numeric parameter '${name}'.`);
    return fallback;
  }
  const val = Number(String(raw).trim());
  if (!Number.isFinite(val)) {
    throw new HttpError(422, `Invalid numeric parameter '${name}': '${raw}'.`);
  }
  if (min !== null && (exclusiveMin ? val <= min : val < min)) {
    throw new HttpError(422, `Parameter '${name}' (${val}) must be ${exclusiveMin ? ">" : ">="} ${min}.`);
  }
  if (max !== null && val > max) {
    throw new HttpError(422, `Parameter '${name}' (${val}) must be <= ${max}.`);
  }
  return val;
}

function parseBoolParam(raw, fallback = false) {
  if (raw === null || raw === undefined || raw === "") return fallback;
  const norm = String(raw).trim().toLowerCase();
  if (["true", "1", "yes"].includes(norm)) return true;
  if (["false", "0", "no"].includes(norm)) return false;
  throw new HttpError(422, `Invalid boolean value: '${raw}'.`);
}

function parseNoradPath(token) {
  const id = parseIntParam(token, "norad_id", { min: MIN_NORAD_ID, max: MAX_NORAD_ID });
  const entry = getSatelliteById(id);
  if (!entry) {
    throw new HttpError(
      404,
      `Satellite with NORAD ID ${id} is not in the configured Voyager catalog. Query GET /api/satellites to list available satellites.`
    );
  }
  return { noradId: id, entry };
}

function parseOptionalUtc(raw, name) {
  if (!raw || !String(raw).trim()) return null;
  try {
    return parseUtcTimestamp(raw);
  } catch {
    throw new HttpError(422, `Invalid ISO-8601 UTC timestamp for '${name}': '${raw}'.`);
  }
}

function mapDomainError(err, noradId = null) {
  if (err instanceof HttpError) return err;
  if (err instanceof SatelliteDataNotFoundError) {
    return new HttpError(404, err.message);
  }
  if (err instanceof UpstreamUnavailableError) {
    return new HttpError(
      503,
      "Satellite orbital data is temporarily unavailable from CelesTrak. Please try again shortly.",
      { "Retry-After": String(FAILURE_RETRY_SECONDS) }
    );
  }
  if (err instanceof InvalidOrbitalDataError) {
    return new HttpError(
      502,
      `Received invalid orbital elements${noradId ? ` for NORAD ID ${noradId}` : ""} from the upstream provider.`
    );
  }
  if (err instanceof PropagationError || err instanceof RangeError) {
    return new HttpError(422, err.message);
  }
  console.error(JSON.stringify({ level: "error", msg: "Unhandled Worker API error", error: String(err) }));
  return new HttpError(500, "An unexpected server error occurred while processing orbital data.");
}

function cacheHeaders(record, elementStatus = null) {
  const hdrs = {
    "X-Data-Stale": record.is_stale ? "true" : "false",
    "X-Data-Age-Seconds": record.age_seconds.toFixed(1)
  };
  if (elementStatus) hdrs["X-Element-Status"] = elementStatus;
  return hdrs;
}

function buildPositionPayload(record, entry, { targetDate, recordTrail }) {
  const calcAt = new Date();
  const pos = calculateSatellitePosition(record.data, targetDate || calcAt);
  const elemFresh = assessElementFreshness(record.data, targetDate || calcAt);
  const { freshness, warnings } = buildFreshnessSummary(record, elemFresh);

  if (recordTrail && !targetDate) {
    recordTrailPosition({
      noradId: record.norad_id,
      timeUtc: pos.time_utc,
      latitude: pos.latitude,
      longitude: pos.longitude,
      altitudeKm: pos.altitude_km,
      speedKmS: pos.speed_km_s,
      propagationModel: pos.propagation_model,
      elementEpochUtc: freshness.epoch_utc,
      dataStale: Boolean(record.is_stale || freshness.element_status === "stale")
    });
  }

  return {
    norad_id: record.norad_id,
    satellite: pos.satellite,
    display_name: entry?.name || null,
    category: entry?.category || null,
    classification: "predicted_orbital_position",
    is_measured_telemetry: false,
    propagation_model: pos.propagation_model,
    reference_frame: "PEF / WGS-84 geodetic (GMST)",
    time_standard: "UTC",
    time_utc: pos.time_utc,
    calculated_at_utc: calcAt.toISOString(),
    latitude: pos.latitude,
    longitude: pos.longitude,
    altitude_km: pos.altitude_km,
    speed_km_s: Number(pos.speed_km_s.toFixed(4)),
    velocity_teme_km_s: pos.velocity,
    recommended_update_interval_seconds:
      entry?.recommended_update_interval_seconds || DEFAULT_UPDATE_INTERVAL_SEC,
    data_freshness: freshness,
    warnings,
    disclaimer: PREDICTED_POSITION_DISCLAIMER
  };
}

export async function handleApiRequest(
  request,
  env = {},
  ctx = null,
  { fetchImpl = globalThis.fetch, useBundledFallback = true } = {}
) {
  const gpOpts = { fetchImpl, ctx, useBundledFallback };
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: buildCorsHeaders(request, env) });
  }
  if (request.method !== "GET") {
    return jsonResponse({ detail: "Method not allowed." }, { status: 405, request, env });
  }

  const url = new URL(request.url);
  const rawPath = url.pathname.startsWith("/api") ? url.pathname.slice(4) || "/" : url.pathname;
  const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, "") : rawPath;
  const sp = url.searchParams;

  try {
    if (path === "/") {
      return jsonResponse(
        { project: "VOYAGER SAT TRACKER", description: "Serverless Multi-Satellite Orbital API", status: "Online" },
        { request, env }
      );
    }

    if (path === "/health") {
      return jsonResponse(
        {
          status: "Healthy",
          backend: "Cloudflare Workers",
          server: "Cloudflare Edge",
          orbital_cache: getIsolateCacheStatus(ISS_NORAD_ID),
          catalog_count: CATALOG_RECORDS.length,
          multi_satellite_cache: getMultiSatelliteCacheSummary(),
          recommended_update_interval_seconds: DEFAULT_UPDATE_INTERVAL_SEC,
          trail_storage_enabled: true,
          rate_limit: {
            enabled: false,
            standard_requests_per_window: 120,
            expensive_requests_per_window: 30,
            window_seconds: 60
          }
        },
        { request, env }
      );
    }

    if (path === "/satellites") {
      const q = sp.get("q");
      const category = sp.get("category");
      const status = sp.get("status");
      const orbitRegime = sp.get("orbit_regime");
      const operator = sp.get("operator");
      if (category && !VALID_CATEGORIES.has(category)) {
        throw new HttpError(422, `Unknown satellite category '${category}'.`);
      }
      if (status && !VALID_STATUSES.has(status)) {
        throw new HttpError(422, `Unknown tracking status '${status}'.`);
      }
      const limit = parseIntParam(sp.get("limit"), "limit", { min: 1, max: 200, fallback: 50 });
      const offset = parseIntParam(sp.get("offset"), "offset", { min: 0, max: 10_000, fallback: 0 });
      const matched = searchSatellites({ query: q, category, status, orbitRegime, operator });
      const page = matched.slice(offset, offset + limit);

      return jsonResponse(
        {
          total: matched.length,
          returned: page.length,
          offset,
          limit,
          default_update_interval_seconds: DEFAULT_UPDATE_INTERVAL_SEC,
          allow_unregistered_norad: false,
          filters: {
            q: q || null,
            category: category || null,
            status: status || null,
            orbit_regime: orbitRegime ? orbitRegime.toUpperCase() : null,
            operator: operator || null
          },
          categories: getCategories(),
          satellites: page.map(serializeCatalogRecord)
        },
        { request, env }
      );
    }

    if (path === "/satellites/categories") {
      return jsonResponse(
        { categories: getCategories(), total_satellites: CATALOG_RECORDS.length },
        { request, env }
      );
    }

    if (path === "/satellites/positions") {
      const targetDate = parseOptionalUtc(sp.get("at"), "at");
      const recordTrail = parseBoolParam(sp.get("record_trail"), false);
      const idsParam = sp.get("ids");
      const category = sp.get("category");
      if (category && !VALID_CATEGORIES.has(category)) {
        throw new HttpError(422, `Unknown satellite category '${category}'.`);
      }

      const requestedIds = [];
      if (idsParam && idsParam.trim()) {
        for (const rawTok of idsParam.split(",")) {
          const tok = rawTok.trim();
          if (!tok) continue;
          const nid = parseIntParam(tok, "ids", { min: MIN_NORAD_ID, max: MAX_NORAD_ID });
          if (!requestedIds.includes(nid)) requestedIds.push(nid);
        }
        if (requestedIds.length === 0) {
          throw new HttpError(422, "Parameter 'ids' did not contain any valid NORAD IDs.");
        }
      } else {
        for (const rec of searchSatellites({ category: category || "", status: "active" })) {
          requestedIds.push(rec.norad_id);
        }
      }

      if (requestedIds.length > MAX_BATCH_SATELLITES) {
        throw new HttpError(422, `Requested ${requestedIds.length} satellites, exceeding maximum ${MAX_BATCH_SATELLITES}.`);
      }

      const errorsById = new Map();
      const fetchIds = [];
      for (const nid of requestedIds) {
        if (!getSatelliteById(nid)) {
          errorsById.set(nid, {
            norad_id: nid,
            status_code: 404,
            detail: `Satellite with NORAD ID ${nid} is not in the configured Voyager catalog.`
          });
        } else {
          fetchIds.push(nid);
        }
      }

      const { records, errors } = await fetchGpRecordsBatch(fetchIds, gpOpts);
      for (const [nid, err] of errors.entries()) {
        const mapped = mapDomainError(err, nid);
        errorsById.set(nid, { norad_id: nid, status_code: mapped.status, detail: mapped.detail });
      }

      const positions = [];
      for (const nid of requestedIds) {
        const rec = records.get(nid);
        if (!rec) continue;
        try {
          positions.push(buildPositionPayload(rec, getSatelliteById(nid), { targetDate, recordTrail }));
        } catch (err) {
          const mapped = mapDomainError(err, nid);
          errorsById.set(nid, { norad_id: nid, status_code: mapped.status, detail: mapped.detail });
        }
      }

      const errorsList = requestedIds.filter((nid) => errorsById.has(nid)).map((nid) => errorsById.get(nid));
      return jsonResponse(
        {
          classification: "predicted_orbital_position",
          is_measured_telemetry: false,
          time_standard: "UTC",
          calculated_at_utc: new Date().toISOString(),
          requested_count: requestedIds.length,
          returned_count: positions.length,
          error_count: errorsList.length,
          positions,
          errors: errorsList,
          disclaimer: PREDICTED_POSITION_DISCLAIMER
        },
        { request, env }
      );
    }

    // Legacy ISS endpoints preserved for compatibility
    if (path === "/satellite/iss/metadata") {
      return jsonResponse(
        {
          name: "International Space Station",
          short_name: "ISS",
          norad_id: 25544,
          cospar_id: "1998-067A",
          orbit_type: "Low Earth Orbit (LEO)",
          launch_date: "1998-11-20",
          launch_vehicle: "Space Shuttle Endeavour (STS-88)",
          launch_site: "Kennedy Space Center, Florida, USA",
          operator: "NASA, Roscosmos",
          tracking_source: "CelesTrak",
          position_method: "SGP4 Orbital Propagation",
          coordinate_system: "PEF / WGS-84 (Earth-Fixed)",
          status: "Active"
        },
        { request, env }
      );
    }

    if (path === "/satellite/iss") {
      const rec = await fetchGpRecord(ISS_NORAD_ID, gpOpts);
      const pos = calculateSatellitePosition(rec.data, new Date());
      const fresh = assessElementFreshness(rec.data, new Date());
      recordTrailPosition({
        noradId: ISS_NORAD_ID,
        timeUtc: pos.time_utc,
        latitude: pos.latitude,
        longitude: pos.longitude,
        altitudeKm: pos.altitude_km,
        speedKmS: pos.speed_km_s,
        propagationModel: pos.propagation_model,
        elementEpochUtc: fresh.epoch_utc,
        dataStale: Boolean(rec.is_stale || fresh.status === "stale")
      });
      return jsonResponse(
        {
          satellite: pos.satellite,
          norad_id: ISS_NORAD_ID,
          time_utc: pos.time_utc,
          latitude: pos.latitude,
          longitude: pos.longitude,
          altitude_km: pos.altitude_km,
          velocity: pos.velocity,
          data_stale: rec.is_stale,
          data_age_seconds: rec.age_seconds,
          warning: rec.warning
        },
        { headers: cacheHeaders(rec, fresh.status), request, env }
      );
    }

    if (path === "/satellite/iss/orbital-data") {
      const rec = await fetchGpRecord(ISS_NORAD_ID, gpOpts);
      const d = rec.data;
      return jsonResponse(
        {
          satellite: d.OBJECT_NAME,
          norad_id: d.NORAD_CAT_ID,
          object_id: d.OBJECT_ID,
          epoch: d.EPOCH,
          inclination: d.INCLINATION,
          eccentricity: d.ECCENTRICITY,
          mean_motion: d.MEAN_MOTION,
          raan: d.RA_OF_ASC_NODE,
          argument_of_pericenter: d.ARG_OF_PERICENTER,
          mean_anomaly: d.MEAN_ANOMALY,
          data_stale: rec.is_stale,
          data_age_seconds: rec.age_seconds,
          warning: rec.warning
        },
        { headers: cacheHeaders(rec), request, env }
      );
    }

    // /satellites/{norad_id}[/subroute]
    const satMatch = path.match(/^\/satellites\/([^/]+)(?:\/([^/]+))?$/);
    if (satMatch) {
      const { noradId, entry } = parseNoradPath(decodeURIComponent(satMatch[1]));
      const sub = satMatch[2] || "";

      if (!sub) {
        return jsonResponse(
          {
            ...serializeCatalogRecord(entry),
            cache_status: getIsolateCacheStatus(noradId),
            endpoints: {
              position: `/api/satellites/${noradId}/position`,
              orbital_data: `/api/satellites/${noradId}/orbital-data`,
              orbit: `/api/satellites/${noradId}/orbit`,
              passes: `/api/satellites/${noradId}/passes`,
              trail: `/api/satellites/${noradId}/trail`
            }
          },
          { request, env }
        );
      }

      if (sub === "position") {
        const targetDate = parseOptionalUtc(sp.get("at"), "at");
        const recordTrail = parseBoolParam(sp.get("record_trail"), true);
        const rec = await fetchGpRecord(noradId, gpOpts);
        const payload = buildPositionPayload(rec, entry, { targetDate, recordTrail });
        return jsonResponse(payload, {
          headers: cacheHeaders(rec, payload.data_freshness.element_status),
          request,
          env
        });
      }

      if (sub === "orbital-data") {
        const rec = await fetchGpRecord(noradId, gpOpts);
        const d = rec.data;
        const derived = computeOrbitalParameters(d);
        const elemFresh = assessElementFreshness(d);
        const { freshness, warnings } = buildFreshnessSummary(rec, elemFresh);
        return jsonResponse(
          {
            norad_id: rec.norad_id,
            satellite: d.OBJECT_NAME,
            display_name: entry.name,
            object_id: d.OBJECT_ID,
            classification: "mean_orbital_elements",
            is_measured_telemetry: false,
            time_standard: "UTC",
            epoch: d.EPOCH,
            epoch_utc: freshness.epoch_utc,
            inclination: d.INCLINATION,
            eccentricity: d.ECCENTRICITY,
            mean_motion: d.MEAN_MOTION,
            raan: d.RA_OF_ASC_NODE,
            argument_of_pericenter: d.ARG_OF_PERICENTER,
            mean_anomaly: d.MEAN_ANOMALY,
            derived_parameters: derived,
            data_freshness: freshness,
            warnings
          },
          { headers: cacheHeaders(rec, freshness.element_status), request, env }
        );
      }

      if (sub === "orbit") {
        const startTime = parseOptionalUtc(sp.get("start_time"), "start_time");
        const durationMinutes = parseFloatParam(sp.get("duration_minutes"), "duration_minutes", {
          min: 0,
          exclusiveMin: true,
          max: MAX_ORBIT_DURATION_MINUTES
        });
        const includePastMinutes = parseFloatParam(sp.get("include_past_minutes"), "include_past_minutes", {
          min: 0,
          max: MAX_ORBIT_DURATION_MINUTES,
          fallback: 0
        });
        const stepSeconds = parseIntParam(sp.get("step_seconds"), "step_seconds", { min: 5, max: 3600 });
        const rec = await fetchGpRecord(noradId, gpOpts);
        const payload = computeOrbitPath(rec, { startTime, durationMinutes, includePastMinutes, stepSeconds });
        payload.display_name = entry.name;
        return jsonResponse(payload, {
          headers: cacheHeaders(rec, payload.data_freshness.element_status),
          request,
          env
        });
      }

      if (sub === "passes") {
        const lat = parseFloatParam(sp.get("lat"), "lat", { min: -90, max: 90, required: true });
        const lon = parseFloatParam(sp.get("lon"), "lon", { min: -180, max: 180, required: true });
        const elevationM = parseFloatParam(sp.get("elevation_m"), "elevation_m", { min: -500, max: 10000, fallback: 0 });
        const minElevationDeg = parseFloatParam(sp.get("min_elevation_deg"), "min_elevation_deg", {
          min: 0,
          max: 89,
          fallback: 10
        });
        const days = parseFloatParam(sp.get("days"), "days", { min: 0.1, max: MAX_PASS_DAYS, fallback: 2 });
        const maxPasses = parseIntParam(sp.get("max_passes"), "max_passes", { min: 1, max: 50, fallback: 10 });
        const startTime = parseOptionalUtc(sp.get("start_time"), "start_time");
        const rec = await fetchGpRecord(noradId, gpOpts);
        const payload = predictPasses(rec, {
          latitude: lat,
          longitude: lon,
          elevationM,
          minElevationDeg,
          days,
          maxPasses,
          startTime
        });
        payload.display_name = entry.name;
        return jsonResponse(payload, {
          headers: cacheHeaders(rec, payload.data_freshness.element_status),
          request,
          env
        });
      }

      if (sub === "trail") {
        const limit = parseIntParam(sp.get("limit"), "limit", { min: 1, max: 500, fallback: 120 });
        const sinceMinutes = parseFloatParam(sp.get("since_minutes"), "since_minutes", {
          min: 0,
          exclusiveMin: true
        });
        const points = getTrailPoints(noradId, { limit, sinceMinutes });
        return jsonResponse(
          {
            norad_id: noradId,
            display_name: entry.name,
            classification: "historical_calculated_position",
            is_measured_telemetry: false,
            time_standard: "UTC",
            persistence_enabled: false,
            point_count: points.length,
            points
          },
          { request, env }
        );
      }
    }

    return jsonResponse({ detail: `API endpoint '${url.pathname}' not found.` }, { status: 404, request, env });
  } catch (err) {
    const mapped = mapDomainError(err);
    return jsonResponse({ detail: mapped.detail }, { status: mapped.status, headers: mapped.headers, request, env });
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      return handleApiRequest(request, env, ctx);
    }
    if (env?.ASSETS && typeof env.ASSETS.fetch === "function") {
      return env.ASSETS.fetch(request);
    }
    return new Response("Not Found", { status: 404 });
  }
};
