// Right panel component: propagated orbital telemetry, 2D ground-track plot,
// Keplerian elements, data freshness, warnings, and retry feedback.

import { renderGroundTrackSvg } from "../groundTrackSvg.js";
import {
  formatAgeHours,
  formatCacheAge,
  formatDegrees,
  formatEpoch,
  formatPeriodMinutes,
  formatSignedFixed,
  parseNumber
} from "../telemetry.js";

const TONE_COLORS = {
  online: "#34D399",
  connecting: "#FBBF24",
  warn: "#FBBF24",
  offline: "#F87171"
};

function setText(el, value, fallback = "---") {
  if (!el) return;
  el.textContent = value === null || value === undefined || value === "" ? fallback : String(value);
}

export function createTelemetryPanel(elements, { onRetry }) {
  let latestSegments = [];
  let latestPosition = null;
  let accentColor = "#8AEBFF";
  let showGroundTrack = true;

  function redrawMiniTrack() {
    if (!elements.groundTrackPlot) return;
    elements.groundTrackPlot.innerHTML = renderGroundTrackSvg({
      segments: latestSegments,
      position: latestPosition,
      accentColor,
      showTrack: showGroundTrack
    });
  }

  function setStatus(tone, label) {
    const color = TONE_COLORS[tone] || TONE_COLORS.connecting;
    if (elements.statusDot) {
      elements.statusDot.style.backgroundColor = color;
    }
    if (elements.statusLabel) {
      elements.statusLabel.textContent = label;
      elements.statusLabel.style.color = color;
    }
  }

  function setFreshnessBadge(status, ageHours) {
    if (!elements.freshnessBadge) return;
    const normalized = String(status || "").toLowerCase();
    const ageText = ageHours !== null && ageHours !== undefined ? ` · ${formatAgeHours(ageHours)}` : "";
    if (normalized === "fresh") {
      elements.freshnessBadge.textContent = `FRESH${ageText}`;
      elements.freshnessBadge.dataset.tone = "fresh";
      elements.freshnessBadge.hidden = false;
    } else if (normalized === "aging") {
      elements.freshnessBadge.textContent = `AGING${ageText}`;
      elements.freshnessBadge.dataset.tone = "warn";
      elements.freshnessBadge.hidden = false;
    } else if (normalized === "stale") {
      elements.freshnessBadge.textContent = `STALE${ageText}`;
      elements.freshnessBadge.dataset.tone = "error";
      elements.freshnessBadge.hidden = false;
    } else {
      elements.freshnessBadge.hidden = true;
    }
  }

  function setFeedback(message, { tone = "muted", showRetry = false } = {}) {
    setText(elements.trackingMessage, message, "");
    if (elements.trackingMessage) {
      elements.trackingMessage.dataset.tone = tone;
    }
    if (elements.retryButton) {
      elements.retryButton.hidden = !showRetry;
    }
  }

  const handleRetry = () => onRetry?.();
  elements.retryButton?.addEventListener("click", handleRetry);

  redrawMiniTrack();

  return {
    setAccentColor(color) {
      accentColor = color || "#8AEBFF";
      if (elements.altitude) elements.altitude.style.color = accentColor;
      redrawMiniTrack();
    },
    setGroundTrackVisible(visible) {
      showGroundTrack = Boolean(visible);
      if (elements.groundTrackCaption) {
        elements.groundTrackCaption.textContent = showGroundTrack
          ? "Equirectangular · 1 orbit"
          : "Track overlay hidden";
      }
      redrawMiniTrack();
    },
    resetForSelection(satelliteName) {
      latestSegments = [];
      latestPosition = null;
      setStatus("connecting", "SYNCING");
      setText(elements.altitude, "---");
      setText(elements.speed, "---");
      setText(elements.latitude, "---");
      setText(elements.longitude, "---");
      setText(elements.inclination, "---");
      setText(elements.period, "---");
      setText(elements.eccentricity, "---");
      setText(elements.raan, "---");
      setText(elements.meanAnomaly, "---");
      setText(elements.meanMotion, "---");
      setText(elements.perigee, "---");
      setText(elements.apogee, "---");
      setText(elements.calcTimestamp, "Calculating...");
      setText(elements.epochValue, "---");
      setText(elements.cacheStatus, "---");
      if (elements.freshnessBadge) elements.freshnessBadge.hidden = true;
      setFeedback(`Fetching GP elements for ${satelliteName || "selected satellite"}...`, {
        tone: "muted",
        showRetry: false
      });
      redrawMiniTrack();
    },
    setStatus,
    setFeedback,
    renderPosition(parsed) {
      latestPosition = { longitude: parsed.longitude, latitude: parsed.latitude };
      setText(elements.altitude, formatSignedFixed(parsed.altitudeKm, 1));
      setText(elements.speed, parsed.speedKmS !== null ? parsed.speedKmS.toFixed(2) : "---");
      setText(elements.latitude, formatDegrees(parsed.latitude, "N", "S"));
      setText(elements.longitude, formatDegrees(parsed.longitude, "E", "W"));
      setText(elements.calcTimestamp, formatEpoch(parsed.timeUtc));
      if (elements.calcTimestamp && parsed.timeUtc) {
        elements.calcTimestamp.dateTime = parsed.timeUtc;
      }

      if (parsed.epochUtc) {
        setText(elements.epochValue, formatEpoch(parsed.epochUtc));
      }
      setFreshnessBadge(parsed.elementStatus, parsed.epochAgeHours);

      if (parsed.cacheAgeSeconds !== null) {
        const prefix = parsed.isStale ? "Stale fallback · " : "Cached · ";
        setText(elements.cacheStatus, `${prefix}${formatCacheAge(parsed.cacheAgeSeconds)}`);
      }

      if (parsed.isStale) {
        setStatus("warn", "CACHED");
        setFeedback(
          parsed.warning ||
            "CelesTrak is temporarily unavailable. Propagating from previously fetched GP elements.",
          { tone: "warn", showRetry: true }
        );
      } else if (parsed.elementStatus === "stale") {
        setStatus("warn", "STALE GP");
        setFeedback(
          parsed.warning || "Orbital element epoch is stale; propagated accuracy may be reduced.",
          { tone: "warn", showRetry: false }
        );
      } else if (parsed.elementStatus === "aging") {
        setStatus("warn", "AGING GP");
        setFeedback(
          parsed.warning || "Orbital element epoch is aging; accuracy is gradually decreasing.",
          { tone: "warn", showRetry: false }
        );
      } else {
        setStatus("online", "CALCULATED");
        setFeedback(
          `${parsed.propagationModel} propagated from CelesTrak GP · not measured telemetry.`,
          { tone: "muted", showRetry: false }
        );
      }

      redrawMiniTrack();
    },
    renderOrbitalData(data) {
      if (!data || typeof data !== "object") return;
      const derived = data.derived_parameters || {};
      const freshness = data.data_freshness || {};

      const inc = parseNumber(data.inclination);
      const ecc = parseNumber(data.eccentricity);
      const raan = parseNumber(data.raan);
      const ma = parseNumber(data.mean_anomaly);
      const mm = parseNumber(data.mean_motion);
      const periodMin =
        parseNumber(derived.orbital_period_minutes) ?? (mm && mm > 0 ? 1440 / mm : null);

      setText(elements.inclination, inc === null ? null : `${inc.toFixed(2)}°`);
      setText(elements.period, formatPeriodMinutes(periodMin));
      setText(elements.eccentricity, ecc === null ? null : ecc.toFixed(6));
      setText(elements.raan, raan === null ? null : `${raan.toFixed(2)}°`);
      setText(elements.meanAnomaly, ma === null ? null : `${ma.toFixed(2)}°`);
      setText(elements.meanMotion, mm === null ? null : `${mm.toFixed(4)} /d`);
      setText(elements.perigee, formatSignedFixed(derived.perigee_altitude_km, 1, " km"));
      setText(elements.apogee, formatSignedFixed(derived.apogee_altitude_km, 1, " km"));

      const epochStr = freshness.epoch_utc || data.epoch_utc || data.epoch;
      if (epochStr) {
        setText(elements.epochValue, formatEpoch(epochStr));
      }
      if (freshness.element_status) {
        setFreshnessBadge(freshness.element_status, freshness.epoch_age_hours);
      }
    },
    renderGroundTrack(orbitData) {
      latestSegments = Array.isArray(orbitData?.ground_track_segments)
        ? orbitData.ground_track_segments
        : [];
      if (elements.groundTrackCaption) {
        if (!showGroundTrack) {
          elements.groundTrackCaption.textContent = "Track overlay hidden";
        } else if (orbitData?.duration_minutes) {
          const hrs = orbitData.duration_minutes / 60;
          const span =
            hrs >= 3 ? `${hrs.toFixed(1)}h span` : `${Math.round(orbitData.duration_minutes)}m span`;
          elements.groundTrackCaption.textContent = `Equirectangular · ${span}`;
        } else {
          elements.groundTrackCaption.textContent = "Equirectangular · WGS-84";
        }
      }
      redrawMiniTrack();
    },
    destroy() {
      elements.retryButton?.removeEventListener("click", handleRetry);
    }
  };
}
