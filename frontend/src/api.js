// Resilient HTTP client with timeouts, abort handling, and single-flight deduplication.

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
