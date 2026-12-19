// SGP4/SDP4 orbital propagation, Keplerian derived parameters, antimeridian-split
// orbit paths, and geometric pass prediction powered by satellite.js.

import * as sat from "satellite.js";
import { InvalidOrbitalDataError } from "./gpStore.js";

export const MU_EARTH_KM3_S2 = 398600.4418;
export const EARTH_EQUATORIAL_RADIUS_KM = 6378.137;
export const SECONDS_PER_DAY = 86400.0;
export const MINUTES_PER_DAY = 1440.0;
export const SIDEREAL_DAY_MINUTES = 1436.068;
export const DEEP_SPACE_PERIOD_MINUTES = 225.0;

export const MAX_ORBIT_POINTS = 720;
export const MAX_ORBIT_DURATION_MINUTES = 2880;
export const MAX_PASS_DAYS = 7.0;

const LEO_WARN_HOURS = 24.0;
const LEO_STALE_HOURS = 168.0;
const DEEP_WARN_HOURS = 168.0;
const DEEP_STALE_HOURS = 720.0;
const REFINEMENT_PRECISION_SEC = 0.5;
const GOLDEN_CONJ = (Math.sqrt(5) - 1) / 2;

export const PREDICTED_POSITION_DISCLAIMER =
  "Calculated position propagated from NORAD GP orbital elements using SGP4/SDP4 " +
  "and transformed from TEME to WGS-84 geodetic via GMST. This is a model prediction, " +
  "not direct measured satellite telemetry.";

export const DERIVED_PARAMETER_NOTE =
  "Semi-major axis, apogee/perigee altitudes, and mean orbital speed are derived " +
  "from the GP mean motion and eccentricity using Kepler's third law " +
  "(mu = 398600.4418 km^3/s^2) and WGS-84 equatorial radius (6378.137 km).";

const NAIVE_ISO_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;
const satrecCache = new Map();

export class PropagationError extends Error {
  constructor(message) {
    super(message);
    this.name = "PropagationError";
  }
}

export function parseUtcTimestamp(raw) {
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) throw new InvalidOrbitalDataError("Invalid Date.");
    return raw;
  }
  const str = String(raw ?? "").trim();
  if (!str) throw new InvalidOrbitalDataError("Empty UTC timestamp.");
  const normalized = NAIVE_ISO_RE.test(str) ? `${str.replace(" ", "T")}Z` : str;
  const dt = new Date(normalized);
  if (Number.isNaN(dt.getTime())) {
    throw new InvalidOrbitalDataError(`Invalid ISO-8601 UTC timestamp: '${raw}'.`);
  }
  return dt;
}

export function getSatrec(gpData) {
  const key = `${gpData.NORAD_CAT_ID}:${gpData.EPOCH}:${gpData.ELEMENT_SET_NO ?? ""}`;
  const cached = satrecCache.get(key);
  if (cached) return cached;

  let rec;
  try {
    rec = sat.json2satrec(gpData);
  } catch (err) {
    throw new InvalidOrbitalDataError(`Failed to initialize SGP4/SDP4 model: ${err?.message || err}`);
  }
  if (!rec || (rec.error && rec.error !== 0)) {
    throw new InvalidOrbitalDataError(`SGP4 initialization error code ${rec?.error}.`);
  }
  satrecCache.set(key, rec);
  if (satrecCache.size > 256) {
    satrecCache.delete(satrecCache.keys().next().value);
  }
  return rec;
}

export function propagationModelName(satrec) {
  return satrec?.method === "d" ? "SDP4" : "SGP4";
}

export function assessElementFreshness(gpData, atDate = new Date()) {
  const epochDate = parseUtcTimestamp(gpData.EPOCH);
  const ageHours = (atDate.getTime() - epochDate.getTime()) / 3_600_000;
  const absAge = Math.abs(ageHours);
  const periodMin = MINUTES_PER_DAY / Number(gpData.MEAN_MOTION);
  const isDeep = periodMin >= DEEP_SPACE_PERIOD_MINUTES;

  const warnHours = isDeep ? DEEP_WARN_HOURS : LEO_WARN_HOURS;
  const staleHours = isDeep ? DEEP_STALE_HOURS : LEO_STALE_HOURS;
  const label = isDeep ? "deep-space (MEO/GEO)" : "near-Earth (LEO)";

  let status = "fresh";
  let warning = null;
  if (absAge >= staleHours) {
    status = "stale";
    warning =
      `Orbital elements are ${(ageHours / 24).toFixed(1)} days from epoch for a ${label} ` +
      "orbit; propagated position accuracy may be significantly degraded.";
  } else if (absAge >= warnHours) {
    status = "aging";
    warning =
      `Orbital elements are ${ageHours.toFixed(1)} hours from epoch for a ${label} ` +
      "orbit; propagation uncertainty is increasing.";
  }

  return {
    epoch_utc: epochDate.toISOString(),
    epoch_age_hours: Number(ageHours.toFixed(2)),
    status,
    warning
  };
}

export function buildFreshnessSummary(record, elementFreshness) {
  const warnings = [];
  if (record.is_stale && record.warning) warnings.push(record.warning);
  if (elementFreshness.warning) warnings.push(elementFreshness.warning);

  return {
    freshness: {
      source: record.source,
      cache_fetched_at_utc: record.fetched_at_utc,
      cache_age_seconds: record.age_seconds,
      cache_stale: record.is_stale,
      epoch_utc: elementFreshness.epoch_utc,
      epoch_age_hours: elementFreshness.epoch_age_hours,
      element_status: elementFreshness.status
    },
    warnings
  };
}

export function computeOrbitalParameters(gpData) {
  const mm = Number(gpData.MEAN_MOTION);
  const ecc = Number(gpData.ECCENTRICITY);
  const inc = Number(gpData.INCLINATION);

  const periodMinutes = MINUTES_PER_DAY / mm;
  const periodSeconds = SECONDS_PER_DAY / mm;
  const mmRadS = (mm * 2 * Math.PI) / SECONDS_PER_DAY;
  const aKm = Math.cbrt(MU_EARTH_KM3_S2 / (mmRadS * mmRadS));

  const apogeeAlt = aKm * (1 + ecc) - EARTH_EQUATORIAL_RADIUS_KM;
  const perigeeAlt = aKm * (1 - ecc) - EARTH_EQUATORIAL_RADIUS_KM;
  const meanAlt = aKm - EARTH_EQUATORIAL_RADIUS_KM;
  const meanSpeed = Math.sqrt(MU_EARTH_KM3_S2 / aKm);

  let inferredRegime = "HEO";
  if (ecc >= 0.25) inferredRegime = "HEO";
  else if (Math.abs(periodMinutes - SIDEREAL_DAY_MINUTES) <= 30) {
    inferredRegime = inc < 1.0 ? "GEO" : "GSO";
  } else if (meanAlt <= 2000) inferredRegime = "LEO";
  else if (meanAlt < 35000) inferredRegime = "MEO";

  const isDeep = periodMinutes >= DEEP_SPACE_PERIOD_MINUTES;
  const revRaw = gpData.REV_AT_EPOCH;
  const elsetRaw = gpData.ELEMENT_SET_NO;

  return {
    orbital_period_minutes: Number(periodMinutes.toFixed(4)),
    orbital_period_seconds: Number(periodSeconds.toFixed(2)),
    revolutions_per_day: Number(mm.toFixed(8)),
    semi_major_axis_km: Number(aKm.toFixed(3)),
    apogee_altitude_km: Number(apogeeAlt.toFixed(3)),
    perigee_altitude_km: Number(perigeeAlt.toFixed(3)),
    mean_altitude_km: Number(meanAlt.toFixed(3)),
    mean_speed_km_s: Number(meanSpeed.toFixed(4)),
    orbit_regime_inferred: inferredRegime,
    propagation_regime: isDeep ? "deep_space" : "near_earth",
    propagation_model: isDeep ? "SDP4" : "SGP4",
    bstar_drag_term: gpData.BSTAR !== undefined && gpData.BSTAR !== null ? Number(gpData.BSTAR) : null,
    mean_motion_dot:
      gpData.MEAN_MOTION_DOT !== undefined && gpData.MEAN_MOTION_DOT !== null
        ? Number(gpData.MEAN_MOTION_DOT)
        : null,
    rev_at_epoch: revRaw !== undefined && revRaw !== null && revRaw !== "" ? Math.trunc(Number(revRaw)) : null,
    element_set_no:
      elsetRaw !== undefined && elsetRaw !== null && elsetRaw !== "" ? Math.trunc(Number(elsetRaw)) : null,
    assumptions: DERIVED_PARAMETER_NOTE
  };
}

export function calculateSatellitePosition(gpData, atDate = new Date()) {
  const satrec = getSatrec(gpData);
  const pv = sat.propagate(satrec, atDate);
  if (!pv || !pv.position || !pv.velocity || typeof pv.position === "boolean") {
    throw new PropagationError(
      `SGP4/SDP4 propagation failed (error code ${satrec.error || "unknown"}).`
    );
  }

  const gmst = sat.gstime(atDate);
  const geo = sat.eciToGeodetic(pv.position, gmst);
  const latitude = sat.degreesLat(geo.latitude);
  const longitude = sat.degreesLong(geo.longitude);
  const altitudeKm = geo.height;
  const vel = [pv.velocity.x, pv.velocity.y, pv.velocity.z];

  if (![latitude, longitude, altitudeKm, ...vel].every(Number.isFinite)) {
    throw new PropagationError("SGP4/SDP4 produced non-finite coordinates.");
  }
  const speedKmS = Math.hypot(vel[0], vel[1], vel[2]);

  return {
    satellite: String(gpData.OBJECT_NAME),
    norad_id: Math.trunc(Number(gpData.NORAD_CAT_ID)),
    time_utc: atDate.toISOString(),
    latitude,
    longitude,
    altitude_km: altitudeKm,
    velocity: vel,
    speed_km_s: speedKmS,
    propagation_model: propagationModelName(satrec)
  };
}

function defaultOrbitStepSeconds(durationMinutes, periodMinutes) {
  const base = periodMinutes < 180 ? 60 : periodMinutes < 800 ? 300 : 600;
  const minStep = Math.ceil((durationMinutes * 60) / (MAX_ORBIT_POINTS - 1));
  return Math.max(base, minStep, 5);
}

export function computeOrbitPath(
  record,
  { startTime = null, durationMinutes = null, stepSeconds = null, includePastMinutes = 0 } = {}
) {
  const gpData = record.data;
  const satrec = getSatrec(gpData);
  const periodMinutes = MINUTES_PER_DAY / Number(gpData.MEAN_MOTION);
  const anchor = startTime ? parseUtcTimestamp(startTime) : new Date();
  const futureMin = durationMinutes === null ? periodMinutes : Number(durationMinutes);
  const pastMin = Number(includePastMinutes || 0);
  const totalMin = futureMin + pastMin;

  if (!Number.isFinite(totalMin) || totalMin <= 0) {
    throw new RangeError("Total orbit duration must be greater than zero.");
  }
  if (totalMin > MAX_ORBIT_DURATION_MINUTES) {
    throw new RangeError(
      `Requested total duration (${totalMin.toFixed(1)} min) exceeds maximum ${MAX_ORBIT_DURATION_MINUTES} minutes.`
    );
  }

  const step = stepSeconds === null ? defaultOrbitStepSeconds(totalMin, periodMinutes) : Math.trunc(Number(stepSeconds));
  if (!Number.isFinite(step) || step < 5 || step > 3600) {
    throw new RangeError("step_seconds must be between 5 and 3600 seconds.");
  }

  const totalSec = totalMin * 60;
  const pastSec = pastMin * 60;
  const numSteps = Math.floor(totalSec / step) + 1;
  if (numSteps > MAX_ORBIT_POINTS) {
    throw new RangeError(
      `Requested path requires ${numSteps} samples, exceeding maximum ${MAX_ORBIT_POINTS}.`
    );
  }

  const offsets = [];
  for (let i = 0; i < numSteps; i += 1) offsets.push(i * step);
  if (offsets[offsets.length - 1] < totalSec && offsets.length < MAX_ORBIT_POINTS) {
    offsets.push(totalSec);
  }

  const windowStartMs = anchor.getTime() - pastSec * 1000;
  const elemFreshness = assessElementFreshness(gpData, anchor);
  const { freshness, warnings } = buildFreshnessSummary(record, elemFreshness);

  const points = [];
  const segments = [];
  let currentSeg = [];
  let segIndex = 0;
  let prevLon = null;
  let skipped = 0;

  for (const offsetSec of offsets) {
    const sampleDate = new Date(windowStartMs + offsetSec * 1000);
    const pv = sat.propagate(satrec, sampleDate);
    if (!pv || !pv.position || !pv.velocity || typeof pv.position === "boolean") {
      skipped += 1;
      if (currentSeg.length > 0) {
        segments.push(currentSeg);
        currentSeg = [];
        segIndex += 1;
        prevLon = null;
      }
      continue;
    }

    const geo = sat.eciToGeodetic(pv.position, sat.gstime(sampleDate));
    const lat = sat.degreesLat(geo.latitude);
    const lon = sat.degreesLong(geo.longitude);
    const alt = geo.height;
    if (![lat, lon, alt].every(Number.isFinite)) {
      skipped += 1;
      continue;
    }

    if (prevLon !== null && Math.abs(lon - prevLon) > 180) {
      if (currentSeg.length > 0) {
        segments.push(currentSeg);
        currentSeg = [];
      }
      segIndex += 1;
    }

    const relSec = offsetSec - pastSec;
    const speed = Math.hypot(pv.velocity.x, pv.velocity.y, pv.velocity.z);
    points.push({
      time_utc: sampleDate.toISOString(),
      offset_seconds: Number(relSec.toFixed(1)),
      latitude: Number(lat.toFixed(6)),
      longitude: Number(lon.toFixed(6)),
      altitude_km: Number(alt.toFixed(3)),
      speed_km_s: Number(speed.toFixed(4)),
      segment_index: segIndex,
      is_future: relSec >= 0
    });
    currentSeg.push([Number(lon.toFixed(6)), Number(lat.toFixed(6))]);
    prevLon = lon;
  }

  if (currentSeg.length > 0) segments.push(currentSeg);
  if (points.length === 0) {
    throw new PropagationError("SGP4/SDP4 propagation failed for entire orbit window.");
  }
  if (skipped > 0) {
    warnings.push(`${skipped} orbit sample(s) could not be propagated and were omitted.`);
  }

  return {
    norad_id: record.norad_id,
    satellite: String(gpData.OBJECT_NAME),
    classification: "predicted_orbital_path",
    is_measured_telemetry: false,
    propagation_model: propagationModelName(satrec),
    reference_frame: "PEF / WGS-84 geodetic (GMST)",
    time_standard: "UTC",
    anchor_time_utc: anchor.toISOString(),
    start_time_utc: new Date(windowStartMs).toISOString(),
    end_time_utc: new Date(windowStartMs + offsets[offsets.length - 1] * 1000).toISOString(),
    duration_minutes: Number(totalMin.toFixed(2)),
    step_seconds: step,
    orbital_period_minutes: Number(periodMinutes.toFixed(4)),
    point_count: points.length,
    segment_count: segments.length,
    truncated: skipped > 0,
    points,
    ground_track_segments: segments,
    data_freshness: freshness,
    warnings,
    disclaimer: PREDICTED_POSITION_DISCLAIMER
  };
}

function lookAt(satrec, observerGd, ms) {
  const dt = new Date(ms);
  const pv = sat.propagate(satrec, dt);
  if (!pv || !pv.position || typeof pv.position === "boolean") return null;
  const ecf = sat.eciToEcf(pv.position, sat.gstime(dt));
  const look = sat.ecfToLookAngles(observerGd, ecf);
  return {
    time_utc: dt.toISOString(),
    azimuth_deg: Number(((sat.radiansToDegrees(look.azimuth) + 360) % 360).toFixed(2)),
    elevation_deg: Number(sat.radiansToDegrees(look.elevation).toFixed(2)),
    range_km: Number(look.rangeSat.toFixed(2))
  };
}

export function predictPasses(
  record,
  { latitude, longitude, elevationM = 0, minElevationDeg = 10, days = 2, maxPasses = 10, startTime = null }
) {
  if (days <= 0 || days > MAX_PASS_DAYS) {
    throw new RangeError(`days must be between 0.1 and ${MAX_PASS_DAYS}.`);
  }
  const gpData = record.data;
  const satrec = getSatrec(gpData);
  const periodMin = MINUTES_PER_DAY / Number(gpData.MEAN_MOTION);
  const coarseStepSec = periodMin < 120 ? 20 : periodMin < 225 ? 45 : periodMin < 1000 ? 300 : 600;

  const start = startTime ? parseUtcTimestamp(startTime) : new Date();
  const startMs = start.getTime();
  const endMs = startMs + days * 86_400_000;
  const observerGd = {
    longitude: sat.degreesToRadians(longitude),
    latitude: sat.degreesToRadians(latitude),
    height: elevationM / 1000
  };

  const samples = [];
  for (let ms = startMs; ms <= endMs; ms += coarseStepSec * 1000) {
    samples.push({ ms, ev: lookAt(satrec, observerGd, ms) });
  }
  if (samples[samples.length - 1].ms < endMs) {
    samples.push({ ms: endMs, ev: lookAt(satrec, observerGd, endMs) });
  }

  const bisect = (loMs, hiMs, rising) => {
    let a = loMs;
    let b = hiMs;
    for (let i = 0; i < 12; i += 1) {
      const mid = 0.5 * (a + b);
      const ev = lookAt(satrec, observerGd, mid);
      const above = Boolean(ev && ev.elevation_deg >= minElevationDeg);
      if (rising ? above : !above) b = mid;
      else a = mid;
    }
    return rising ? b : a;
  };

  const refinePeak = (leftMs, rightMs) => {
    let a = leftMs;
    let b = rightMs;
    let c = b - GOLDEN_CONJ * (b - a);
    let d = a + GOLDEN_CONJ * (b - a);
    let fc = lookAt(satrec, observerGd, c)?.elevation_deg ?? -90;
    let fd = lookAt(satrec, observerGd, d)?.elevation_deg ?? -90;
    while (b - a > REFINEMENT_PRECISION_SEC * 1000) {
      if (fc >= fd) {
        b = d;
        d = c;
        fd = fc;
        c = b - GOLDEN_CONJ * (b - a);
        fc = lookAt(satrec, observerGd, c)?.elevation_deg ?? -90;
      } else {
        a = c;
        c = d;
        fc = fd;
        d = a + GOLDEN_CONJ * (b - a);
        fd = lookAt(satrec, observerGd, d)?.elevation_deg ?? -90;
      }
    }
    return 0.5 * (a + b);
  };

  const rawWindows = [];
  let activeStartIdx = null;
  for (let i = 0; i < samples.length; i += 1) {
    const above = Boolean(samples[i].ev && samples[i].ev.elevation_deg >= minElevationDeg);
    if (above && activeStartIdx === null) activeStartIdx = i;
    else if (!above && activeStartIdx !== null) {
      rawWindows.push([activeStartIdx, i - 1]);
      activeStartIdx = null;
    }
  }
  if (activeStartIdx !== null) rawWindows.push([activeStartIdx, samples.length - 1]);

  const allAbove = rawWindows.length === 1 && rawWindows[0][0] === 0 && rawWindows[0][1] === samples.length - 1;
  const passes = [];

  for (let w = 0; w < rawWindows.length && passes.length < maxPasses; w += 1) {
    const [iStart, iEnd] = rawWindows[w];
    const inStart = iStart === 0;
    const inEnd = iEnd === samples.length - 1;
    const aosMs = inStart ? samples[0].ms : bisect(samples[iStart - 1].ms, samples[iStart].ms, true);
    const losMs = inEnd ? samples[iEnd].ms : bisect(samples[iEnd].ms, samples[iEnd + 1].ms, false);

    let peakIdx = iStart;
    for (let k = iStart + 1; k <= iEnd; k += 1) {
      if ((samples[k].ev?.elevation_deg ?? -90) > (samples[peakIdx].ev?.elevation_deg ?? -90)) {
        peakIdx = k;
      }
    }
    const leftBound = Math.max(aosMs, samples[Math.max(0, peakIdx - 1)].ms);
    const rightBound = Math.min(losMs, samples[Math.min(samples.length - 1, peakIdx + 1)].ms);
    const tcaMs = refinePeak(leftBound, rightBound);

    const aos = lookAt(satrec, observerGd, aosMs);
    const tca = lookAt(satrec, observerGd, tcaMs);
    const los = lookAt(satrec, observerGd, losMs);
    if (!aos || !tca || !los) continue;

    passes.push({
      pass_number: passes.length + 1,
      aos,
      tca,
      los,
      duration_seconds: Number(Math.max(0, (losMs - aosMs) / 1000).toFixed(1)),
      max_elevation_deg: tca.elevation_deg,
      in_progress_at_start: inStart,
      in_progress_at_end: inEnd
    });
  }

  const elemFreshness = assessElementFreshness(gpData, start);
  const { freshness, warnings } = buildFreshnessSummary(record, elemFreshness);

  return {
    norad_id: record.norad_id,
    satellite: String(gpData.OBJECT_NAME),
    classification: "predicted_pass_schedule",
    is_measured_telemetry: false,
    time_standard: "UTC",
    observer: { latitude, longitude, elevation_m: elevationM },
    window_start_utc: start.toISOString(),
    window_end_utc: new Date(endMs).toISOString(),
    days,
    min_elevation_deg: minElevationDeg,
    visibility_summary: allAbove
      ? "continuously_visible"
      : rawWindows.length > 0
        ? "passes_found"
        : "not_visible_in_window",
    total_passes_found: rawWindows.length,
    returned_passes: passes.length,
    truncated: rawWindows.length > passes.length,
    passes,
    assumptions: {
      time_standard: "UTC",
      propagation_model: propagationModelName(satrec),
      reference_frame: "PEF / WGS-84 topocentric ENU (GMST)",
      elevation_type: "Geometric (atmospheric refraction not applied)",
      horizon_model: "WGS-84 ellipsoid (local terrain not modeled)",
      optical_visibility_modeled: false,
      optical_visibility_note: "Geometric radio/line-of-sight passes; sunlight/eclipse not filtered.",
      maneuvers_modeled: false,
      maneuvers_note: "Assumes ballistic motion from epoch GP elements.",
      coarse_step_seconds: coarseStepSec,
      refinement_precision_seconds: REFINEMENT_PRECISION_SEC,
      detection_note: "Coarse grid scan refined with bisection (AOS/LOS) and golden-section (TCA).",
      iers_mode: "GMST sidereal rotation (satellite.js)"
    },
    data_freshness: freshness,
    warnings
  };
}
