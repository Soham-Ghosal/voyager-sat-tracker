// Pure telemetry status and HTTP/network error mapping for VOYAGER SAT TRACKER.

import { ApiError } from "./api.js";

export function derivePositionStatus(parsed) {
  if (parsed.isStale) {
    return {
      telemetryTone: "warn",
      telemetryLabel: "CACHED",
      feedbackMsg:
        parsed.warning ||
        "CelesTrak is temporarily unavailable. Propagating from previously fetched GP elements.",
      feedbackTone: "warn",
      showRetry: true
    };
  }
  if (parsed.elementStatus === "stale") {
    return {
      telemetryTone: "warn",
      telemetryLabel: "STALE GP",
      feedbackMsg:
        parsed.warning || "Orbital element epoch is stale; propagated accuracy may be reduced.",
      feedbackTone: "warn",
      showRetry: false
    };
  }
  if (parsed.elementStatus === "aging") {
    return {
      telemetryTone: "warn",
      telemetryLabel: "AGING GP",
      feedbackMsg:
        parsed.warning || "Orbital element epoch is aging; accuracy is gradually decreasing.",
      feedbackTone: "warn",
      showRetry: false
    };
  }
  return {
    telemetryTone: "nominal",
    telemetryLabel: "PROPAGATED",
    feedbackMsg: `${parsed.propagationModel} propagated from CelesTrak GP · not measured telemetry.`,
    feedbackTone: "muted",
    showRetry: false
  };
}

export function mapPositionError(error, { hasValidPosition = false } = {}) {
  const isNetwork = error instanceof ApiError && error.isNetworkError;
  const isRateLimited = error instanceof ApiError && error.status === 429;
  const isUpstream = error instanceof ApiError && (error.status === 502 || error.status === 503);

  if (isNetwork) {
    return {
      isOffline: true,
      patch: {
        isBackendOnline: false,
        backendTone: "offline",
        backendLabel: "OFFLINE",
        telemetryTone: "error",
        telemetryLabel: "OFFLINE",
        feedbackMsg: hasValidPosition
          ? "Backend API is unreachable. Showing the last calculated position."
          : "Backend API is unreachable.",
        feedbackTone: "error",
        showRetry: true
      }
    };
  }
  if (isRateLimited) {
    return {
      isOffline: false,
      patch: {
        telemetryTone: "warn",
        telemetryLabel: "RATE LIMIT",
        feedbackMsg: error.message || "API rate limit reached. Waiting before retrying.",
        feedbackTone: "warn",
        showRetry: false
      }
    };
  }
  if (isUpstream) {
    return {
      isOffline: false,
      patch: {
        telemetryTone: "warn",
        telemetryLabel: "UNAVAILABLE",
        feedbackMsg: hasValidPosition
          ? "CelesTrak orbital data is temporarily unavailable. Showing the last valid position."
          : "CelesTrak orbital data is temporarily unavailable. Retrying automatically.",
        feedbackTone: "warn",
        showRetry: true
      }
    };
  }
  return {
    isOffline: false,
    patch: {
      telemetryTone: "error",
      telemetryLabel: "DEGRADED",
      feedbackMsg: error?.message || "Unable to propagate position for this satellite.",
      feedbackTone: "error",
      showRetry: true
    }
  };
}
