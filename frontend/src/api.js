// Resilient HTTP client with timeouts, abort handling, single-flight deduplication,
// and accessors for both the multi-satellite and legacy ISS FastAPI endpoints.

import { normalizeLegacyMetadata } from "./telemetry.js";

export class ApiError extends Error {
  constructor(
    message,
    {
      status = null,
      isNetworkError = false,
      isTimeout = false,
      isAbort = false,
      retryAfterSeconds = null,
      cause = undefined
    } = {}
  ) {
    super(message, cause ? { cause } : undefined);
    this.name = "ApiError";
    this.status = status;
    this.isNetworkError = isNetworkError;
    this.isTimeout = isTimeout;
    this.isAbort = isAbort;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function parseRetryAfter(headerValue) {
  if (!headerValue) return null;
  const seconds = Number.parseInt(String(headerValue).trim(), 10);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

export async function fetchJSON(
  baseUrl,
  endpoint,
  { timeoutMs = 8000, signal = undefined, fetchImpl = globalThis.fetch } = {}
) {
  if (typeof fetchImpl !== "function") {
    throw new ApiError("Fetch API is not available in this environment.", {
      isNetworkError: true
    });
  }

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) {
      throw new ApiError("Request aborted.", { isAbort: true, cause: signal.reason });
    }
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const timeoutId =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;

  const url = `${baseUrl}${endpoint}`;
  let response;

  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: controller.signal
    });
  } catch (error) {
    if (timedOut) {
      throw new ApiError(`Request timed out after ${timeoutMs} ms.`, {
        isTimeout: true,
        isNetworkError: true,
        cause: error
      });
    }
    if (controller.signal.aborted || error?.name === "AbortError") {
      throw new ApiError("Request aborted.", { isAbort: true, cause: error });
    }
    throw new ApiError(
      error?.message || "Unable to reach the Voyager backend server.",
      { isNetworkError: true, cause: error }
    );
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
    if (signal) signal.removeEventListener("abort", onExternalAbort);
  }

  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const errorBody = await response.json();
      if (typeof errorBody?.detail === "string" && errorBody.detail.trim()) {
        detail = errorBody.detail.trim();
      }
    } catch {
      // Keep the HTTP status message when the body is not JSON.
    }

    throw new ApiError(detail, {
      status: response.status,
      retryAfterSeconds: parseRetryAfter(response.headers?.get?.("Retry-After"))
    });
  }

  try {
    return await response.json();
  } catch (error) {
    throw new ApiError("Backend returned an invalid JSON response.", {
      status: response.status,
      cause: error
    });
  }
}

/**
 * Deduplicates concurrent invocations so only one async call runs at a time.
 * Callers joining while a call is in flight receive the same promise.
 */
export function createSingleFlight(asyncFn) {
  let pending = null;

  return {
    isRunning() {
      return pending !== null;
    },
    run(...args) {
      if (pending !== null) {
        return pending;
      }
      const promise = Promise.resolve()
        .then(() => asyncFn(...args))
        .finally(() => {
          pending = null;
        });
      pending = promise;
      return promise;
    }
  };
}

export function createVoyagerApi({
  baseUrl,
  timeoutMs = 12000,
  fetchImpl = globalThis.fetch
}) {
  const get = (endpoint, signal) =>
    fetchJSON(baseUrl, endpoint, { timeoutMs, signal, fetchImpl });

  return {
    getHealth(signal) {
      return get("/health", signal);
    },
    getSatellites({ query = "", category = "", limit = 100 } = {}, signal) {
      const params = new URLSearchParams();
      if (query.trim()) params.set("q", query.trim());
      if (category.trim()) params.set("category", category.trim());
      params.set("limit", String(limit));
      return get(`/satellites?${params.toString()}`, signal);
    },
    getSatellite(noradId, signal) {
      return get(`/satellites/${encodeURIComponent(noradId)}`, signal);
    },
    getPosition(noradId, { recordTrail = true } = {}, signal) {
      const params = new URLSearchParams();
      params.set("record_trail", String(Boolean(recordTrail)));
      return get(`/satellites/${encodeURIComponent(noradId)}/position?${params.toString()}`, signal);
    },
    getBatchPositions({ ids = null, category = "" } = {}, signal) {
      const params = new URLSearchParams();
      if (Array.isArray(ids) && ids.length > 0) {
        params.set("ids", ids.join(","));
      } else if (category.trim()) {
        params.set("category", category.trim());
      }
      const qs = params.toString();
      return get(qs ? `/satellites/positions?${qs}` : "/satellites/positions", signal);
    },
    getOrbitalData(noradId, signal) {
      return get(`/satellites/${encodeURIComponent(noradId)}/orbital-data`, signal);
    },
    getOrbitPath(noradId, { includePastMinutes = 15, durationMinutes = null, stepSeconds = null } = {}, signal) {
      const params = new URLSearchParams();
      if (includePastMinutes > 0) params.set("include_past_minutes", String(includePastMinutes));
      if (durationMinutes !== null) params.set("duration_minutes", String(durationMinutes));
      if (stepSeconds !== null) params.set("step_seconds", String(stepSeconds));
      const qs = params.toString();
      return get(
        qs
          ? `/satellites/${encodeURIComponent(noradId)}/orbit?${qs}`
          : `/satellites/${encodeURIComponent(noradId)}/orbit`,
        signal
      );
    },
    getTrail(noradId, { limit = 120 } = {}, signal) {
      return get(`/satellites/${encodeURIComponent(noradId)}/trail?limit=${encodeURIComponent(limit)}`, signal);
    },
    getLegacyIssPosition(signal) {
      return get("/satellite/iss", signal);
    },
    getLegacyIssMetadata(signal) {
      return get("/satellite/iss/metadata", signal);
    },
    getLegacyIssOrbitalData(signal) {
      return get("/satellite/iss/orbital-data", signal);
    },
    async loadCatalogOrFallback(signal) {
      try {
        const data = await get("/satellites?limit=100", signal);
        return {
          mode: "multi",
          satellites: Array.isArray(data?.satellites) ? data.satellites : [],
          categories: Array.isArray(data?.categories) ? data.categories : []
        };
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          const meta = await get("/satellite/iss/metadata", signal);
          const issRecord = normalizeLegacyMetadata(meta);
          return {
            mode: "legacy-iss",
            satellites: [issRecord],
            categories: [
              {
                id: "space_station",
                label: "Space Stations",
                description: "Crewed orbital stations",
                count: 1
              }
            ]
          };
        }
        throw error;
      }
    }
  };
}
