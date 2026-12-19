// Polite CelesTrak GP orbital element store backed by the 6-hour GitHub Actions
// snapshot (`gp-data` branch via raw.githubusercontent.com), Cloudflare Edge Cache
// (`caches.default`), isolate memory cache, and a bundled 12-satellite GP snapshot
// fallback so Cloudflare Workers never hits celestrak.org directly or times out.

import BUNDLED_SNAPSHOT from "./gpSnapshot.json" with { type: "json" };

export const SNAPSHOT_CHECK_SECONDS = 1800; // Re-check GitHub Raw snapshot every 30 minutes
export const CACHE_DURATION_SECONDS = 21_600; // 6-hour CelesTrak refresh cadence
export const STALE_MAX_AGE_SECONDS = 604_800; // 7-day stale ceiling
export const FAILURE_RETRY_SECONDS = 30;

export const GP_SNAPSHOT_URL =
  "https://raw.githubusercontent.com/Soham-Ghosal/voyager-sat-tracker/gp-data/gp_snapshot.json";

const MAX_ISOLATE_ENTRIES = 128;
const MAX_RESPONSE_BYTES = 262_144;
const UPSTREAM_TIMEOUT_MS = 6_000;
const EDGE_SNAPSHOT_CACHE_KEY = "https://voyager-gp-cache.internal/v3/snapshot";
const USER_AGENT = "VoyagerSatTracker/2.0 (Cloudflare Workers Orbital Tracker)";

const REQUIRED_GP_STRINGS = ["OBJECT_NAME", "OBJECT_ID", "EPOCH"];
const REQUIRED_GP_NUMBERS = [
  "NORAD_CAT_ID",
  "MEAN_MOTION",
  "ECCENTRICITY",
  "INCLINATION",
  "RA_OF_ASC_NODE",
  "ARG_OF_PERICENTER",
  "MEAN_ANOMALY"
];

export class SatelliteDataNotFoundError extends Error {
  constructor(noradId) {
    super(`No active GP orbital elements were found for NORAD ID ${noradId}.`);
    this.name = "SatelliteDataNotFoundError";
  }
}

export class InvalidOrbitalDataError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvalidOrbitalDataError";
  }
}

export class UpstreamUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "UpstreamUnavailableError";
  }
}

// Isolate-level plain JSON data cache only (never stores Request/Response/Promise I/O).
const isolateEntries = new Map();
let lastSnapshotCheckedAtMs = 0;
let lastGlobalOutageMs = 0;
let lastGlobalErrorText = null;

function setIsolateEntry(noradId, entry) {
  if (isolateEntries.has(noradId)) isolateEntries.delete(noradId);
  isolateEntries.set(noradId, entry);
  while (isolateEntries.size > MAX_ISOLATE_ENTRIES) {
    const oldestKey = isolateEntries.keys().next().value;
    isolateEntries.delete(oldestKey);
  }
}

function parseFetchedAtMs(isoText, fallbackMs) {
  if (typeof isoText === "string" && isoText.trim()) {
    const parsed = Date.parse(isoText);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallbackMs;
}

export function validateGpRecord(raw, expectedNoradId = null) {
  const item = Array.isArray(raw) ? raw[0] : raw;
  if (!item || typeof item !== "object") {
    throw new InvalidOrbitalDataError("Upstream GP payload is empty or not an object.");
  }

  for (const field of REQUIRED_GP_STRINGS) {
    if (typeof item[field] !== "string" || !item[field].trim()) {
      throw new InvalidOrbitalDataError(`GP record missing required string field '${field}'.`);
    }
  }

  const normalized = { ...item };
  for (const field of REQUIRED_GP_NUMBERS) {
    const num = Number(item[field]);
    if (!Number.isFinite(num)) {
      throw new InvalidOrbitalDataError(`GP record has invalid numeric field '${field}'.`);
    }
    normalized[field] = field === "NORAD_CAT_ID" ? Math.trunc(num) : num;
  }

  if (normalized.MEAN_MOTION <= 0) {
    throw new InvalidOrbitalDataError("GP MEAN_MOTION must be positive.");
  }
  if (normalized.ECCENTRICITY < 0 || normalized.ECCENTRICITY >= 1) {
    throw new InvalidOrbitalDataError("GP ECCENTRICITY must be in [0, 1).");
  }
  if (expectedNoradId !== null && normalized.NORAD_CAT_ID !== expectedNoradId) {
    throw new InvalidOrbitalDataError(
      `GP NORAD_CAT_ID (${normalized.NORAD_CAT_ID}) did not match requested ${expectedNoradId}.`
    );
  }
  return normalized;
}

async function readBoundedText(response, maxBytes = MAX_RESPONSE_BYTES) {
  const declared = Number(response.headers?.get?.("content-length") || 0);
  if (declared > maxBytes) {
    throw new InvalidOrbitalDataError(`Upstream GP payload exceeded ${maxBytes} bytes.`);
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    const txt = await response.text();
    if (txt.length > maxBytes) {
      throw new InvalidOrbitalDataError(`Upstream GP payload exceeded ${maxBytes} bytes.`);
    }
    return txt;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new InvalidOrbitalDataError(`Upstream GP payload exceeded ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function getEdgeCache() {
  try {
    return typeof caches !== "undefined" && caches.default ? caches.default : null;
  } catch {
    return null;
  }
}

function ingestSnapshotObject(snapshotObj, checkedAtMs) {
  if (!snapshotObj || typeof snapshotObj !== "object" || !snapshotObj.records || typeof snapshotObj.records !== "object") {
    return 0;
  }
  const fetchedAtMs = parseFetchedAtMs(snapshotObj.fetched_at_utc, checkedAtMs);
  let count = 0;
  for (const [key, rawRec] of Object.entries(snapshotObj.records)) {
    const nid = Number.parseInt(key, 10);
    if (!Number.isFinite(nid)) continue;
    try {
      const validated = validateGpRecord(rawRec, nid);
      setIsolateEntry(nid, { data: validated, fetchedAtMs, checkedAtMs });
      count += 1;
    } catch {
      // Skip malformed individual record without poisoning healthy satellites.
    }
  }
  if (count > 0) {
    lastSnapshotCheckedAtMs = checkedAtMs;
  }
  return count;
}

async function hydrateFromEdgeCache(nowMs) {
  const cache = getEdgeCache();
  if (!cache) return false;
  try {
    const hit = await cache.match(EDGE_SNAPSHOT_CACHE_KEY);
    if (!hit) return false;
    const parsed = JSON.parse(await readBoundedText(hit));
    if (parsed && typeof parsed.checkedAtMs === "number" && parsed.snapshot) {
      const count = ingestSnapshotObject(parsed.snapshot, parsed.checkedAtMs);
      return count > 0 && (nowMs - parsed.checkedAtMs) / 1000 <= SNAPSHOT_CHECK_SECONDS;
    }
  } catch {
    // Ignore malformed edge cache entries.
  }
  return false;
}

function writeEdgeSnapshotCache(snapshot, checkedAtMs, ctx) {
  const cache = getEdgeCache();
  if (!cache) return;
  const res = new Response(JSON.stringify({ checkedAtMs, snapshot }), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": `public, max-age=${SNAPSHOT_CHECK_SECONDS}`
    }
  });
  const writePromise = cache.put(EDGE_SNAPSHOT_CACHE_KEY, res).catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(writePromise);
  }
}

function getBundledFallbackEntry(noradId, nowMs) {
  const rawRec = BUNDLED_SNAPSHOT?.records?.[String(noradId)];
  if (!rawRec) return null;
  try {
    const validated = validateGpRecord(rawRec, noradId);
    const fetchedAtMs = parseFetchedAtMs(BUNDLED_SNAPSHOT?.fetched_at_utc, nowMs);
    return { data: validated, fetchedAtMs, checkedAtMs: 0, isBundled: true };
  } catch {
    return null;
  }
}

function toCachedOrbitalData(noradId, entry, nowMs, { forceStale = false, warning = null } = {}) {
  const ageSeconds = Math.max(0, Number(((nowMs - entry.fetchedAtMs) / 1000).toFixed(1)));
  const ageStale = ageSeconds > CACHE_DURATION_SECONDS;
  const isStale = Boolean(forceStale || ageStale);
  let resolvedWarning = warning;
  if (!resolvedWarning && ageStale) {
    resolvedWarning = "Serving cached GP orbital elements older than the 6-hour refresh target.";
  }
  return {
    norad_id: noradId,
    data: entry.data,
    source: "CelesTrak GP",
    fetched_at_utc: new Date(entry.fetchedAtMs).toISOString(),
    age_seconds: ageSeconds,
    is_stale: isStale,
    warning: resolvedWarning
  };
}

async function refreshSnapshotOnce({ fetchImpl, ctx, nowMs, targetNoradId }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  let response;
  try {
    response = await fetchImpl(GP_SNAPSHOT_URL, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": USER_AGENT
      },
      signal: controller.signal,
      cf: { cacheTtl: SNAPSHOT_CHECK_SECONDS, cacheEverything: true }
    });
  } catch (err) {
    lastGlobalOutageMs = nowMs;
    lastGlobalErrorText = err?.message || "Timed out fetching GP orbital snapshot.";
    throw new UpstreamUnavailableError(lastGlobalErrorText);
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    lastGlobalOutageMs = nowMs;
    lastGlobalErrorText = `GP snapshot upstream returned HTTP ${response.status}.`;
    throw new UpstreamUnavailableError(lastGlobalErrorText);
  }

  const rawText = (await readBoundedText(response)).trim();
  if (!rawText || rawText === "No GP data found") {
    throw new SatelliteDataNotFoundError(targetNoradId);
  }

  let parsedJson;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new InvalidOrbitalDataError("GP snapshot upstream returned malformed JSON.");
  }

  if (parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson) && parsedJson.records) {
    const count = ingestSnapshotObject(parsedJson, nowMs);
    if (count === 0) {
      throw new InvalidOrbitalDataError("GP snapshot contained zero valid orbital records.");
    }
    lastGlobalOutageMs = 0;
    lastGlobalErrorText = null;
    writeEdgeSnapshotCache(parsedJson, nowMs, ctx);
    return;
  }

  // Compatibility with single-record or array GP payloads in custom fetch adapters/tests
  if (Array.isArray(parsedJson) && parsedJson.length === 0) {
    throw new SatelliteDataNotFoundError(targetNoradId);
  }
  const list = Array.isArray(parsedJson) ? parsedJson : [parsedJson];
  let ingested = 0;
  for (const item of list) {
    const validated = validateGpRecord(item);
    setIsolateEntry(validated.NORAD_CAT_ID, {
      data: validated,
      fetchedAtMs: nowMs,
      checkedAtMs: nowMs
    });
    ingested += 1;
  }
  if (ingested === 0) {
    throw new SatelliteDataNotFoundError(targetNoradId);
  }
  lastGlobalOutageMs = 0;
  lastGlobalErrorText = null;
}

export async function fetchGpRecord(
  noradId,
  {
    fetchImpl = globalThis.fetch,
    ctx = null,
    nowMs = Date.now(),
    requestInFlight = null,
    useBundledFallback = true
  } = {}
) {
  let existing = isolateEntries.get(noradId);
  if (existing && existing.checkedAtMs > 0 && (nowMs - existing.checkedAtMs) / 1000 <= SNAPSHOT_CHECK_SECONDS) {
    return toCachedOrbitalData(noradId, existing, nowMs);
  }

  if (!existing || (nowMs - lastSnapshotCheckedAtMs) / 1000 > SNAPSHOT_CHECK_SECONDS) {
    const hydratedFresh = await hydrateFromEdgeCache(nowMs);
    existing = isolateEntries.get(noradId);
    if (hydratedFresh && existing) {
      return toCachedOrbitalData(noradId, existing, nowMs);
    }
  }

  const inCooldown =
    lastGlobalOutageMs > 0 && nowMs - lastGlobalOutageMs < FAILURE_RETRY_SECONDS * 1000;

  if (!inCooldown) {
    try {
      let refreshTask = requestInFlight?.get("__snapshot__");
      if (!refreshTask) {
        refreshTask = refreshSnapshotOnce({ fetchImpl, ctx, nowMs, targetNoradId: noradId });
        requestInFlight?.set("__snapshot__", refreshTask);
      }
      await refreshTask;
      const refreshed = isolateEntries.get(noradId);
      if (refreshed) {
        return toCachedOrbitalData(noradId, refreshed, nowMs);
      }
      if (!useBundledFallback) {
        throw new SatelliteDataNotFoundError(noradId);
      }
    } catch (err) {
      if (err instanceof InvalidOrbitalDataError || err instanceof SatelliteDataNotFoundError) {
        if (!useBundledFallback) throw err;
      }
      existing = isolateEntries.get(noradId);
      if (existing && (nowMs - existing.fetchedAtMs) / 1000 <= STALE_MAX_AGE_SECONDS) {
        return toCachedOrbitalData(noradId, existing, nowMs, {
          forceStale: (nowMs - existing.fetchedAtMs) / 1000 > CACHE_DURATION_SECONDS,
          warning: "Live GP snapshot refresh unavailable; serving cached GP orbital elements."
        });
      }
      if (useBundledFallback) {
        const bundled = getBundledFallbackEntry(noradId, nowMs);
        if (bundled) {
          setIsolateEntry(noradId, bundled);
          return toCachedOrbitalData(noradId, bundled, nowMs, {
            warning:
              (nowMs - bundled.fetchedAtMs) / 1000 > CACHE_DURATION_SECONDS
                ? "Serving bundled CelesTrak GP snapshot while live snapshot sync initializes."
                : null
          });
        }
      }
      throw err;
    }
  }

  // Cooldown active or satellite missing from partial snapshot
  existing = isolateEntries.get(noradId);
  if (existing && (nowMs - existing.fetchedAtMs) / 1000 <= STALE_MAX_AGE_SECONDS) {
    return toCachedOrbitalData(noradId, existing, nowMs, {
      forceStale: (nowMs - existing.fetchedAtMs) / 1000 > CACHE_DURATION_SECONDS,
      warning: "GP snapshot refresh is in cooldown; serving cached GP orbital elements."
    });
  }

  if (useBundledFallback) {
    const bundled = getBundledFallbackEntry(noradId, nowMs);
    if (bundled) {
      setIsolateEntry(noradId, bundled);
      return toCachedOrbitalData(noradId, bundled, nowMs, {
        warning:
          (nowMs - bundled.fetchedAtMs) / 1000 > CACHE_DURATION_SECONDS
            ? "Serving bundled CelesTrak GP snapshot while live snapshot sync is in cooldown."
            : null
      });
    }
  }

  if (inCooldown) {
    throw new UpstreamUnavailableError(
      lastGlobalErrorText || "Orbital GP data upstream is temporarily unavailable (cooldown active)."
    );
  }
  throw new SatelliteDataNotFoundError(noradId);
}

export async function fetchGpRecordsBatch(noradIds, options = {}) {
  const requestInFlight = new Map();
  const records = new Map();
  const errors = new Map();

  await Promise.all(
    noradIds.map(async (id) => {
      try {
        const rec = await fetchGpRecord(id, { ...options, requestInFlight });
        records.set(id, rec);
      } catch (err) {
        errors.set(id, err);
      }
    })
  );
  return { records, errors };
}

export function getIsolateCacheStatus(noradId, nowMs = Date.now()) {
  const entry = isolateEntries.get(noradId);
  if (!entry) {
    return {
      populated: false,
      stale: false,
      age_seconds: null,
      fetched_at_utc: null,
      last_error: lastGlobalErrorText,
      last_error_at_utc: lastGlobalOutageMs ? new Date(lastGlobalOutageMs).toISOString() : null
    };
  }
  const ageSec = Math.max(0, Number(((nowMs - entry.fetchedAtMs) / 1000).toFixed(1)));
  return {
    populated: true,
    stale: ageSec > CACHE_DURATION_SECONDS,
    age_seconds: ageSec,
    fetched_at_utc: new Date(entry.fetchedAtMs).toISOString(),
    last_error: lastGlobalErrorText,
    last_error_at_utc: lastGlobalOutageMs ? new Date(lastGlobalOutageMs).toISOString() : null
  };
}

export function getMultiSatelliteCacheSummary(nowMs = Date.now()) {
  let stale = 0;
  for (const entry of isolateEntries.values()) {
    if ((nowMs - entry.fetchedAtMs) / 1000 > CACHE_DURATION_SECONDS) stale += 1;
  }
  return {
    entries_tracked: isolateEntries.size,
    populated: isolateEntries.size,
    stale,
    errored: lastGlobalOutageMs > 0 ? 1 : 0,
    cache_duration_seconds: CACHE_DURATION_SECONDS,
    snapshot_check_seconds: SNAPSHOT_CHECK_SECONDS,
    max_entries: MAX_ISOLATE_ENTRIES
  };
}

export function clearGpCacheForTests() {
  isolateEntries.clear();
  lastSnapshotCheckedAtMs = 0;
  lastGlobalOutageMs = 0;
  lastGlobalErrorText = null;
}
