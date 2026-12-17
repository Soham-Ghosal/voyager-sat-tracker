// Right rail telemetry view: altitude hero & logarithmic regime gauge, coordinates,
// 2D equirectangular ground-track plot, Keplerian elements, and data provenance.

import { getCategoryStyle } from "../config.js";
import {
  formatAgeHours,
  formatCacheAge,
  formatDegrees,
  formatEpoch,
  formatPeriodMinutes,
  formatSignedFixed,
  parseNumber
} from "../telemetry.js";
import { renderAltitudeGaugeSvg, renderGroundTrackSvg } from "../visuals/plots.js";
import { hasAnyKey, setText } from "./dom.js";

const WATCH_STATUS = ["telemetryTone", "telemetryLabel", "feedbackMsg", "feedbackTone", "showRetry"];
const WATCH_POS = ["selectedPosition", "selectedNoradId", "catalog"];
const WATCH_ORB = ["selectedOrbitalData", "selectedNoradId"];
const WATCH_PLOT = ["selectedPosition", "selectedOrbitPath", "showGroundTrack", "selectedNoradId", "catalog", "apiMode"];

export function createTelemetryView(els, store, { onRetry }) {
  function getAccent(s) {
    const sat = s.catalog.find((item) => item.norad_id === s.selectedNoradId);
    return getCategoryStyle(sat?.category).color;
  }

  function renderFreshness(status, ageHours) {
    if (!els.telFreshness) return;
    const norm = String(status || "").toLowerCase();
    const age = ageHours !== null && ageHours !== undefined ? ` · ${formatAgeHours(ageHours)}` : "";
    if (norm === "fresh") {
      els.telFreshness.textContent = `FRESH${age}`;
      els.telFreshness.dataset.tone = "fresh";
      els.telFreshness.hidden = false;
    } else if (norm === "aging") {
      els.telFreshness.textContent = `AGING${age}`;
      els.telFreshness.dataset.tone = "warn";
      els.telFreshness.hidden = false;
    } else if (norm === "stale") {
      els.telFreshness.textContent = `STALE${age}`;
      els.telFreshness.dataset.tone = "error";
      els.telFreshness.hidden = false;
    } else {
      els.telFreshness.hidden = true;
    }
  }

  function renderStatus() {
    const s = store.get();
    if (els.telStatus) els.telStatus.dataset.tone = s.telemetryTone || "warn";
    setText(els.telStatusText, s.telemetryLabel, "SYNCING");
    setText(els.telMessage, s.feedbackMsg, "");
    if (els.telMessage) els.telMessage.dataset.tone = s.feedbackTone || "muted";
    if (els.btnRetry) els.btnRetry.hidden = !s.showRetry;
  }

  function renderPosition() {
    const s = store.get();
    const pos = s.selectedPosition;
    const accent = getAccent(s);

    if (els.telAltitude) els.telAltitude.style.color = accent;

    if (!pos) {
      setText(els.telAltitude, "---");
      setText(els.telSpeed, "---");
      setText(els.telLatitude, "---");
      setText(els.telLongitude, "---");
      setText(els.telCalculated, s.isBackendOnline ? "Calculating…" : "Awaiting data…");
      setText(els.telCache, "---");
      if (!s.selectedOrbitalData) {
        setText(els.telEpoch, "---");
        if (els.telFreshness) els.telFreshness.hidden = true;
      }
      if (els.telAltitudeGauge) {
        els.telAltitudeGauge.innerHTML = renderAltitudeGaugeSvg(null, accent);
      }
      return;
    }

    setText(els.telAltitude, formatSignedFixed(pos.altitudeKm, 1));
    setText(els.telSpeed, pos.speedKmS !== null ? `${pos.speedKmS.toFixed(2)} km/s` : "---");
    setText(els.telLatitude, formatDegrees(pos.latitude, "N", "S"));
    setText(els.telLongitude, formatDegrees(pos.longitude, "E", "W"));
    setText(els.telCalculated, formatEpoch(pos.timeUtc));
    if (els.telCalculated && pos.timeUtc) els.telCalculated.dateTime = pos.timeUtc;

    if (pos.epochUtc) setText(els.telEpoch, formatEpoch(pos.epochUtc));
    if (pos.epochAgeHours !== null || pos.elementStatus !== "fresh" || s.apiMode === "multi") {
      renderFreshness(pos.elementStatus, pos.epochAgeHours);
    }
    if (pos.cacheAgeSeconds !== null) {
      const prefix = pos.isStale ? "Stale fallback · " : "Cached · ";
      setText(els.telCache, `${prefix}${formatCacheAge(pos.cacheAgeSeconds)}`);
    } else {
      setText(els.telCache, "---");
    }

    if (els.telAltitudeGauge) {
      els.telAltitudeGauge.innerHTML = renderAltitudeGaugeSvg(pos.altitudeKm, accent);
    }
  }

  function renderOrbitalData() {
    const s = store.get();
    const data = s.selectedOrbitalData;
    if (!data || typeof data !== "object") {
      setText(els.telInclination, "---");
      setText(els.telPeriod, "---");
      setText(els.telEccentricity, "---");
      setText(els.telRaan, "---");
      setText(els.telMeanAnomaly, "---");
      setText(els.telMeanMotion, "---");
      setText(els.telPerigee, "---");
      setText(els.telApogee, "---");
      if (!s.selectedPosition?.epochUtc) setText(els.telEpoch, "---");
      return;
    }

    const derived = data.derived_parameters || {};
    const freshness = data.data_freshness || {};
    const inc = parseNumber(data.inclination);
    const ecc = parseNumber(data.eccentricity);
    const raan = parseNumber(data.raan);
    const ma = parseNumber(data.mean_anomaly);
    const mm = parseNumber(data.mean_motion);
    const periodMin =
      parseNumber(derived.orbital_period_minutes) ?? (mm && mm > 0 ? 1440 / mm : null);

    setText(els.telInclination, inc === null ? null : `${inc.toFixed(2)}°`);
    setText(els.telPeriod, formatPeriodMinutes(periodMin));
    setText(els.telEccentricity, ecc === null ? null : ecc.toFixed(6));
    setText(els.telRaan, raan === null ? null : `${raan.toFixed(2)}°`);
    setText(els.telMeanAnomaly, ma === null ? null : `${ma.toFixed(2)}°`);
    setText(els.telMeanMotion, mm === null ? null : `${mm.toFixed(4)} /d`);
    setText(els.telPerigee, formatSignedFixed(derived.perigee_altitude_km, 1, " km"));
    setText(els.telApogee, formatSignedFixed(derived.apogee_altitude_km, 1, " km"));

    const epochStr = freshness.epoch_utc || data.epoch_utc || data.epoch;
    if (epochStr) setText(els.telEpoch, formatEpoch(epochStr));
    if (freshness.element_status) {
      renderFreshness(freshness.element_status, freshness.epoch_age_hours);
    }
  }

  function renderPlot() {
    if (!els.telGroundPlot) return;
    const s = store.get();
    const orbit = s.selectedOrbitPath;
    const pos = s.selectedPosition;
    const segments = Array.isArray(orbit?.ground_track_segments) ? orbit.ground_track_segments : [];

    if (els.telTrackCaption) {
      if (s.apiMode === "legacy-iss") {
        els.telTrackCaption.textContent = "Position only · legacy API";
      } else if (!s.showGroundTrack) {
        els.telTrackCaption.textContent = "Track overlay hidden";
      } else if (orbit?.duration_minutes) {
        const hrs = orbit.duration_minutes / 60;
        const span = hrs >= 3 ? `${hrs.toFixed(1)}h span` : `${Math.round(orbit.duration_minutes)}m span`;
        els.telTrackCaption.textContent = `Equirectangular · ${span}`;
      } else {
        els.telTrackCaption.textContent = "Equirectangular · WGS-84";
      }
    }

    els.telGroundPlot.innerHTML = renderGroundTrackSvg({
      segments,
      position: pos ? { longitude: pos.longitude, latitude: pos.latitude } : null,
      accentColor: getAccent(s),
      showTrack: s.showGroundTrack
    });
  }

  const handleRetry = () => onRetry?.();
  els.btnRetry?.addEventListener("click", handleRetry);

  const unsubscribe = store.subscribe((_s, _prev, keys) => {
    if (hasAnyKey(keys, WATCH_STATUS)) renderStatus();
    if (hasAnyKey(keys, WATCH_POS)) renderPosition();
    if (hasAnyKey(keys, WATCH_ORB)) renderOrbitalData();
    if (hasAnyKey(keys, WATCH_PLOT)) renderPlot();
  });

  renderStatus();
  renderPosition();
  renderOrbitalData();
  renderPlot();

  return {
    destroy() {
      unsubscribe();
      els.btnRetry?.removeEventListener("click", handleRetry);
    }
  };
}
