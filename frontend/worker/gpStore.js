// Polite CelesTrak GP orbital element store with Cloudflare Edge Cache (caches.default),
// isolate memory cache (2-hour TTL, 7-day stale fallback), bounded body reads, and
// request-scoped concurrency control (never sharing I/O promises across requests).

export const CACHE_DURATION_SECONDS = 7200;
export const STALE_MAX_AGE_SECONDS = 604_800;
export const FAILURE_RETRY_SECONDS = 30;
const MAX_ISOLATE_ENTRIES = 128;
const MAX_RESPONSE_BYTES = 65_536;
const UPSTREAM_TIMEOUT_MS = 12_000;
const MAX_BATCH_CONCURRENCY = 2;

const CELESTRAK_URL_TEMPLATE =
  "https://celestrak.org/NORAD/elements/gp.php?CATNR={norad_id}&FORMAT=JSON";
const EDGE_CACHE_KEY_PREFIX = "https://voyager-gp-cache.internal/v2/gp/";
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
    super(`No active GP orbital elements were found for NORAD ID ${noradId} on CelesTrak.`);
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

async function readEdgeCacheEntry(noradId) {
  const cache = getEdgeCache();
  if (!cache) return null;
  try {
    const hit = await cache.match(`${EDGE_CACHE_KEY_PREFIX}${noradId}`);
    if (!hit) return null;
    const parsed = JSON.parse(await readBoundedText(hit));
    if (parsed && typeof parsed.fetchedAtMs === "number" && parsed.data) {
      setIsolateEntry(noradId, parsed);
      return parsed;
    }
  } catch {
    // Ignore malformed edge cache entries.
  }
  return null;
}

function writeEdgeCacheEntry(noradId, entry, ctx) {
  const cache = getEdgeCache();
  if (!cache) return;
  const res = new Response(JSON.stringify(entry), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": `public, max-age=${STALE_MAX_AGE_SECONDS}`
    }
  });
  const writePromise = cache.put(`${EDGE_CACHE_KEY_PREFIX}${noradId}`, res).catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(writePromise);
  }
}

function toCachedOrbitalData(noradId, entry, nowMs, { isStale = false, warning = null } = {}) {
  const ageSeconds = Math.max(0, Number(((nowMs - entry.fetchedAtMs) / 1000).toFixed(1)));
  return {
    norad_id: noradId,
    data: entry.data,
    source: "CelesTrak GP",
    fetched_at_utc: new Date(entry.fetchedAtMs).toISOString(),
    age_seconds: ageSeconds,
    is_stale: isStale,
    warning
  };
}

export async function fetchGpRecord(
  noradId,
  { fetchImpl = globalThis.fetch, ctx = null, nowMs = Date.now(), requestInFlight = null } = {}
) {
  if (requestInFlight?.has(noradId)) {
    return requestInFlight.get(noradId);
  }

  const task = (async () => {
    let existing = isolateEntries.get(noradId) || (await readEdgeCacheEntry(noradId));
    if (existing) {
      const ageSec = (nowMs - existing.fetchedAtMs) / 1000;
      if (ageSec <= CACHE_DURATION_SECONDS) {
        return toCachedOrbitalData(noradId, existing, nowMs, { isStale: false });
      }
    }

    // Respect global outage cooldown to avoid hammering CelesTrak during downtime.
    if (lastGlobalOutageMs > 0 && nowMs - lastGlobalOutageMs < FAILURE_RETRY_SECONDS * 1000) {
      if (existing && (nowMs - existing.fetchedAtMs) / 1000 <= STALE_MAX_AGE_SECONDS) {
        return toCachedOrbitalData(noradId, existing, nowMs, {
          isStale: true,
          warning:
            "CelesTrak is temporarily unreachable; serving previously cached GP orbital elements."
        });
      }
      throw new UpstreamUnavailableError(
        lastGlobalErrorText || "CelesTrak is temporarily unavailable (cooldown active)."
      );
    }

    const url = CELESTRAK_URL_TEMPLATE.replace("{norad_id}", String(noradId));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

    let response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": USER_AGENT
        },
        signal: controller.signal,
        cf: { cacheTtl: CACHE_DURATION_SECONDS, cacheEverything: true }
      });
    } catch (err) {
      lastGlobalOutageMs = Date.now();
      lastGlobalErrorText = err?.message || "Timed out reaching CelesTrak.";
      if (existing && (nowMs - existing.fetchedAtMs) / 1000 <= STALE_MAX_AGE_SECONDS) {
        return toCachedOrbitalData(noradId, existing, nowMs, {
          isStale: true,
          warning:
            "CelesTrak is temporarily unreachable; serving previously cached GP orbital elements."
        });
      }
      throw new UpstreamUnavailableError(lastGlobalErrorText);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      if (response.status === 404) throw new SatelliteDataNotFoundError(noradId);
      lastGlobalOutageMs = Date.now();
      lastGlobalErrorText = `CelesTrak returned HTTP ${response.status}.`;
      if (existing && (nowMs - existing.fetchedAtMs) / 1000 <= STALE_MAX_AGE_SECONDS) {
        return toCachedOrbitalData(noradId, existing, nowMs, {
          isStale: true,
          warning: `CelesTrak returned HTTP ${response.status}; serving cached GP orbital elements.`
        });
      }
      throw new UpstreamUnavailableError(lastGlobalErrorText);
    }

    const rawText = (await readBoundedText(response)).trim();
    if (!rawText || rawText === "No GP data found") {
      throw new SatelliteDataNotFoundError(noradId);
    }

    let parsedJson;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      throw new InvalidOrbitalDataError("CelesTrak returned malformed JSON.");
    }
    if (Array.isArray(parsedJson) && parsedJson.length === 0) {
      throw new SatelliteDataNotFoundError(noradId);
    }

    const validated = validateGpRecord(parsedJson, noradId);
    const entry = { data: validated, fetchedAtMs: Date.now() };
    lastGlobalOutageMs = 0;
    lastGlobalErrorText = null;
    setIsolateEntry(noradId, entry);
    writeEdgeCacheEntry(noradId, entry, ctx);

    return toCachedOrbitalData(noradId, entry, entry.fetchedAtMs, { isStale: false });
  })();

  requestInFlight?.set(noradId, task);
  return task;
}

export async function fetchGpRecordsBatch(noradIds, options = {}) {
  const requestInFlight = new Map();
  const records = new Map();
  const errors = new Map();
  const queue = [...noradIds];

  async function runWorker() {
    while (queue.length > 0) {
      const id = queue.shift();
      try {
        const rec = await fetchGpRecord(id, { ...options, requestInFlight });
        records.set(id, rec);
      } catch (err) {
        errors.set(id, err);
      }
    }
  }

  const workers = Array.from(
    { length: Math.min(MAX_BATCH_CONCURRENCY, queue.length) },
    () => runWorker()
  );
  await Promise.all(workers);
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
    max_entries: MAX_ISOLATE_ENTRIES
  };
}

export function clearGpCacheForTests() {
  isolateEntries.clear();
  lastGlobalOutageMs = 0;
  lastGlobalErrorText = null;
}
