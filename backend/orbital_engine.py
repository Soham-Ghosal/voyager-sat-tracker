"""Generalized SGP4/SDP4 orbital propagation and Astropy TEME-to-ITRS engine."""

from collections import OrderedDict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import logging
import math
from pathlib import Path
import sys
import threading
from typing import Any

from astropy import units as u
from astropy.coordinates import CartesianRepresentation, ITRS, TEME
from astropy.time import Time
from astropy.utils.iers import conf as iers_conf
import numpy as np
from sgp4 import omm
from sgp4.api import SGP4_ERRORS, Satrec, jday

if __package__ in (None, ""):
    _repo_root = str(Path(__file__).resolve().parent.parent)
    if _repo_root not in sys.path:
        sys.path.insert(0, _repo_root)

from backend.config import settings
from backend.orbital_data import (
    CachedOrbitalData,
    InvalidOrbitalDataError,
    parse_gp_epoch_utc,
)

logger = logging.getLogger("voyager.orbital_engine")

# Standard WGS-84 constants used for derived mean orbital parameters.
MU_EARTH_KM3_S2 = 398600.4418
EARTH_EQUATORIAL_RADIUS_KM = 6378.137
SECONDS_PER_DAY = 86400.0
MINUTES_PER_DAY = 1440.0
SIDEREAL_DAY_MINUTES = 1436.068
DEEP_SPACE_PERIOD_THRESHOLD_MINUTES = 225.0

PREDICTED_POSITION_DISCLAIMER = (
    "Calculated position propagated from NORAD GP orbital elements using SGP4/SDP4 "
    "and transformed from TEME to ITRS/WGS-84. This is a model prediction, not "
    "direct measured satellite telemetry."
)

DERIVED_PARAMETER_NOTE = (
    "Semi-major axis, apogee/perigee altitudes, and mean orbital speed are derived "
    "from the GP mean motion and eccentricity using Kepler's third law "
    "(mu = 398600.4418 km^3/s^2) and WGS-84 equatorial radius (6378.137 km)."
)

_SATREC_KEY_FIELDS = (
    "NORAD_CAT_ID",
    "EPOCH",
    "MEAN_MOTION",
    "ECCENTRICITY",
    "INCLINATION",
    "RA_OF_ASC_NODE",
    "ARG_OF_PERICENTER",
    "MEAN_ANOMALY",
    "BSTAR",
    "MEAN_MOTION_DOT",
    "MEAN_MOTION_DDOT",
)

_satrec_lock = threading.Lock()
_satrec_cache: OrderedDict[tuple[Any, ...], Satrec] = OrderedDict()


class PropagationError(RuntimeError):
    """Raised when SGP4/SDP4 propagation or coordinate transformation fails."""

    def __init__(self, message: str, *, error_code: int | None = None) -> None:
        super().__init__(message)
        self.error_code = error_code


@dataclass(frozen=True)
class ElementFreshness:
    """Freshness classification of a GP orbital element set's epoch."""

    epoch_utc: str
    epoch_age_hours: float
    status: str  # "fresh" | "aging" | "stale"
    warning: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "epoch_utc": self.epoch_utc,
            "epoch_age_hours": self.epoch_age_hours,
            "status": self.status,
            "warning": self.warning,
        }


def configure_iers() -> None:
    """
    Configure Astropy IERS behavior so coordinate transformations remain
    reliable offline instead of blocking or crashing when predictive tables age.
    """
    iers_conf.auto_download = settings.iers_auto_download
    iers_conf.auto_max_age = None
    iers_conf.iers_degraded_accuracy = "warn"
    if hasattr(iers_conf, "remote_timeout"):
        iers_conf.remote_timeout = settings.iers_remote_timeout


configure_iers()


def normalize_utc(at_time: datetime | None) -> datetime:
    """Return a timezone-aware UTC datetime."""
    if at_time is None:
        return datetime.now(timezone.utc)
    if at_time.tzinfo is None:
        return at_time.replace(tzinfo=timezone.utc)
    return at_time.astimezone(timezone.utc)


def get_satrec(gp_data: dict[str, Any]) -> Satrec:
    """Return a cached, initialized SGP4/SDP4 Satrec for a GP/OMM dictionary."""
    key = tuple(gp_data.get(field) for field in _SATREC_KEY_FIELDS)
    with _satrec_lock:
        cached = _satrec_cache.get(key)
        if cached is not None:
            _satrec_cache.move_to_end(key)
            return cached

    satellite = Satrec()
    try:
        omm.initialize(satellite, gp_data)
    except Exception as error:
        raise InvalidOrbitalDataError(
            f"Failed to initialize SGP4/SDP4 model from orbital elements: {error}"
        ) from error

    with _satrec_lock:
        _satrec_cache[key] = satellite
        _satrec_cache.move_to_end(key)
        while len(_satrec_cache) > settings.cache_max_entries:
            _satrec_cache.popitem(last=False)

    return satellite


def clear_satrec_cache() -> None:
    """Clear all cached SGP4/SDP4 Satrec instances (primarily for tests)."""
    with _satrec_lock:
        _satrec_cache.clear()


def propagation_model_name(satellite: Satrec) -> str:
    """Return 'SDP4' for deep-space orbits (period >= 225 min) or 'SGP4' for near-Earth."""
    return "SDP4" if getattr(satellite, "method", "n") == "d" else "SGP4"


def assess_element_freshness(
    gp_data: dict[str, Any], *, at_time: datetime | None = None
) -> ElementFreshness:
    """
    Evaluate the age of a GP element set relative to its orbital regime.
    Near-Earth orbits experience stronger atmospheric drag and age faster than MEO/GEO.
    """
    now = normalize_utc(at_time)
    epoch_dt = parse_gp_epoch_utc(gp_data["EPOCH"])
    age_hours = (now - epoch_dt).total_seconds() / 3600.0
    abs_age_hours = abs(age_hours)

    mean_motion = float(gp_data["MEAN_MOTION"])
    period_minutes = MINUTES_PER_DAY / mean_motion
    is_deep_space = period_minutes >= DEEP_SPACE_PERIOD_THRESHOLD_MINUTES

    warn_hours = (
        settings.deep_space_epoch_warn_hours if is_deep_space else settings.leo_epoch_warn_hours
    )
    stale_hours = (
        settings.deep_space_epoch_stale_hours if is_deep_space else settings.leo_epoch_stale_hours
    )
    regime_label = "deep-space (MEO/GEO)" if is_deep_space else "near-Earth (LEO)"

    if abs_age_hours >= stale_hours:
        status = "stale"
        warning = (
            f"Orbital elements are {age_hours / 24.0:.1f} days from epoch for a {regime_label} "
            "orbit; propagated position accuracy may be significantly degraded."
        )
    elif abs_age_hours >= warn_hours:
        status = "aging"
        warning = (
            f"Orbital elements are {age_hours:.1f} hours from epoch for a {regime_label} "
            "orbit; propagation uncertainty is increasing."
        )
    else:
        status = "fresh"
        warning = None

    return ElementFreshness(
        epoch_utc=epoch_dt.isoformat(),
        epoch_age_hours=round(age_hours, 2),
        status=status,
        warning=warning,
    )


def compute_orbital_parameters(gp_data: dict[str, Any]) -> dict[str, Any]:
    """Compute derived mean Keplerian orbital parameters from a validated GP record."""
    mean_motion = float(gp_data["MEAN_MOTION"])
    eccentricity = float(gp_data["ECCENTRICITY"])
    inclination = float(gp_data["INCLINATION"])

    period_minutes = MINUTES_PER_DAY / mean_motion
    period_seconds = SECONDS_PER_DAY / mean_motion
    mean_motion_rad_s = mean_motion * 2.0 * math.pi / SECONDS_PER_DAY
    semi_major_axis_km = (MU_EARTH_KM3_S2 / (mean_motion_rad_s**2)) ** (1.0 / 3.0)

    apogee_radius_km = semi_major_axis_km * (1.0 + eccentricity)
    perigee_radius_km = semi_major_axis_km * (1.0 - eccentricity)
    apogee_altitude_km = apogee_radius_km - EARTH_EQUATORIAL_RADIUS_KM
    perigee_altitude_km = perigee_radius_km - EARTH_EQUATORIAL_RADIUS_KM
    mean_altitude_km = semi_major_axis_km - EARTH_EQUATORIAL_RADIUS_KM
    mean_speed_km_s = math.sqrt(MU_EARTH_KM3_S2 / semi_major_axis_km)

    if eccentricity >= 0.25:
        inferred_regime = "HEO"
    elif abs(period_minutes - SIDEREAL_DAY_MINUTES) <= 30.0:
        inferred_regime = "GEO" if inclination < 1.0 else "GSO"
    elif mean_altitude_km <= 2000.0:
        inferred_regime = "LEO"
    elif mean_altitude_km < 35000.0:
        inferred_regime = "MEO"
    else:
        inferred_regime = "HEO"

    is_deep_space = period_minutes >= DEEP_SPACE_PERIOD_THRESHOLD_MINUTES

    rev_raw = gp_data.get("REV_AT_EPOCH")
    rev_at_epoch = int(rev_raw) if rev_raw not in (None, "") else None
    elset_raw = gp_data.get("ELEMENT_SET_NO")
    element_set_no = int(elset_raw) if elset_raw not in (None, "") else None

    return {
        "orbital_period_minutes": round(period_minutes, 4),
        "orbital_period_seconds": round(period_seconds, 2),
        "revolutions_per_day": round(mean_motion, 8),
        "semi_major_axis_km": round(semi_major_axis_km, 3),
        "apogee_altitude_km": round(apogee_altitude_km, 3),
        "perigee_altitude_km": round(perigee_altitude_km, 3),
        "mean_altitude_km": round(mean_altitude_km, 3),
        "mean_speed_km_s": round(mean_speed_km_s, 4),
        "orbit_regime_inferred": inferred_regime,
        "propagation_regime": "deep_space" if is_deep_space else "near_earth",
        "propagation_model": "SDP4" if is_deep_space else "SGP4",
        "bstar_drag_term": float(gp_data["BSTAR"]) if gp_data.get("BSTAR") not in (None, "") else None,
        "mean_motion_dot": (
            float(gp_data["MEAN_MOTION_DOT"])
            if gp_data.get("MEAN_MOTION_DOT") not in (None, "")
            else None
        ),
        "rev_at_epoch": rev_at_epoch,
        "element_set_no": element_set_no,
        "assumptions": DERIVED_PARAMETER_NOTE,
    }


def offsets_to_jd_arrays(
    start_time_utc: datetime, offsets_seconds: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """
    Convert a UTC base time and offset array (seconds) into split (jd, fr) arrays
    while preserving sub-microsecond Julian Date floating-point precision.
    """
    base_jd, base_fr = jday(
        start_time_utc.year,
        start_time_utc.month,
        start_time_utc.day,
        start_time_utc.hour,
        start_time_utc.minute,
        start_time_utc.second + start_time_utc.microsecond / 1_000_000.0,
    )
    fr_total = base_fr + (offsets_seconds.astype(np.float64) / SECONDS_PER_DAY)
    jd_shift = np.floor(fr_total)
    return base_jd + jd_shift, fr_total - jd_shift


def propagate_itrs_offsets(
    satellite: Satrec, start_time_utc: datetime, offsets_seconds: np.ndarray
) -> tuple[np.ndarray, ITRS, np.ndarray, Time]:
    """
    Vectorized SGP4/SDP4 propagation + TEME-to-ITRS transformation.
    Returns (error_codes, itrs_coords, velocities_teme_km_s, astropy_times).
    """
    jd_arr, fr_arr = offsets_to_jd_arrays(start_time_utc, offsets_seconds)
    errors, positions_km, velocities_km_s = satellite.sgp4_array(jd_arr, fr_arr)

    obs_times = Time(jd_arr, fr_arr, format="jd", scale="utc")

    # Replace non-finite entries on errored points with zeros only for the transform step;
    # callers always inspect `errors` and ignore/reject nonzero rows.
    safe_pos = np.where(np.isfinite(positions_km), positions_km, 0.0)
    teme = TEME(
        CartesianRepresentation(
            safe_pos[:, 0] * u.km,
            safe_pos[:, 1] * u.km,
            safe_pos[:, 2] * u.km,
        ),
        obstime=obs_times,
    )
    itrs = teme.transform_to(ITRS(obstime=obs_times))
    return errors, itrs, velocities_km_s, obs_times


def build_freshness_summary(
    record: CachedOrbitalData, element_freshness: ElementFreshness
) -> tuple[dict[str, Any], list[str]]:
    """Combine cache freshness and orbital element epoch freshness into one payload + warnings."""
    warnings: list[str] = []
    if record.is_stale and record.warning:
        warnings.append(record.warning)
    if element_freshness.warning:
        warnings.append(element_freshness.warning)

    summary = {
        "source": record.source,
        "cache_fetched_at_utc": record.fetched_at_utc,
        "cache_age_seconds": record.age_seconds,
        "cache_stale": record.is_stale,
        "epoch_utc": element_freshness.epoch_utc,
        "epoch_age_hours": element_freshness.epoch_age_hours,
        "element_status": element_freshness.status,
    }
    return summary, warnings


def calculate_satellite_position(
    gp_data: dict[str, Any], *, at_time: datetime | None = None
) -> dict[str, Any]:
    """
    Propagate a validated GP/OMM record to geographic ITRS/WGS-84 coordinates at UTC time.
    Returns strictly native Python floats validated for finiteness and valid ranges.
    """
    satellite = get_satrec(gp_data)
    now = normalize_utc(at_time)
    offsets = np.array([0.0], dtype=np.float64)

    errors, itrs, velocities, _ = propagate_itrs_offsets(satellite, now, offsets)
    error_code = int(errors[0])
    if error_code != 0:
        reason = SGP4_ERRORS.get(error_code, "Unknown SGP4/SDP4 error")
        raise PropagationError(
            f"SGP4/SDP4 propagation failed (code {error_code}): {reason}",
            error_code=error_code,
        )

    vel = [float(component) for component in velocities[0]]
    if not all(math.isfinite(val) for val in vel):
        raise PropagationError("SGP4/SDP4 produced non-finite velocity values.")

    location = itrs.earth_location[0]
    longitude_qty, latitude_qty, altitude_qty = location.to_geodetic()
    latitude = float(latitude_qty.to_value(u.deg))
    longitude = float(longitude_qty.to_value(u.deg))
    altitude_km = float(altitude_qty.to_value(u.km))

    if not all(math.isfinite(val) for val in (latitude, longitude, altitude_km)):
        raise PropagationError("Coordinate transform produced non-finite geodetic values.")
    if not (-90.0 <= latitude <= 90.0) or not (-180.0 <= longitude <= 180.0):
        raise PropagationError(
            f"Coordinate transform produced out-of-range coordinates: lat={latitude}, lon={longitude}"
        )

    speed_km_s = math.hypot(*vel)
    model = propagation_model_name(satellite)
    norad_id = int(gp_data["NORAD_CAT_ID"])

    return {
        "satellite": str(gp_data["OBJECT_NAME"]),
        "norad_id": norad_id,
        "time_utc": now.isoformat(),
        "latitude": latitude,
        "longitude": longitude,
        "altitude_km": altitude_km,
        # Velocity components remain in the SGP4/SDP4 TEME frame (km/s).
        "velocity": vel,
        "speed_km_s": speed_km_s,
        "propagation_model": model,
    }


def default_orbit_step_seconds(duration_minutes: float, period_minutes: float) -> int:
    """Choose a clean sampling interval producing roughly 90-180 points for an orbit path."""
    if period_minutes < 180.0:
        base = 60
    elif period_minutes < 800.0:
        base = 300
    else:
        base = 600
    total_seconds = duration_minutes * 60.0
    max_pts = max(settings.max_orbit_points - 1, 1)
    min_step = math.ceil(total_seconds / max_pts)
    return max(base, min_step, 5)


def compute_orbit_path(
    record: CachedOrbitalData,
    *,
    start_time: datetime | None = None,
    duration_minutes: float | None = None,
    step_seconds: int | None = None,
    include_past_minutes: float = 0.0,
) -> dict[str, Any]:
    """
    Generate a predicted orbital path and antimeridian-split ground track
    using vectorized SGP4/SDP4 propagation and Astropy TEME-to-ITRS conversion.
    """
    gp_data = record.data
    satellite = get_satrec(gp_data)
    mean_motion = float(gp_data["MEAN_MOTION"])
    period_minutes = MINUTES_PER_DAY / mean_motion

    anchor = normalize_utc(start_time)
    future_minutes = period_minutes if duration_minutes is None else float(duration_minutes)
    total_minutes = future_minutes + float(include_past_minutes)

    if total_minutes <= 0:
        raise ValueError("Total orbit duration must be greater than zero.")
    if total_minutes > settings.max_orbit_duration_minutes:
        raise ValueError(
            f"Requested total duration ({total_minutes:.1f} min) exceeds maximum "
            f"{settings.max_orbit_duration_minutes} minutes."
        )

    step = (
        default_orbit_step_seconds(total_minutes, period_minutes)
        if step_seconds is None
        else int(step_seconds)
    )
    if step < 5:
        raise ValueError("step_seconds must be at least 5 seconds.")

    total_seconds = total_minutes * 60.0
    past_seconds = float(include_past_minutes) * 60.0
    num_steps = int(math.floor(total_seconds / step)) + 1
    if num_steps > settings.max_orbit_points:
        raise ValueError(
            f"Requested path requires {num_steps} samples, exceeding maximum "
            f"{settings.max_orbit_points}. Increase step_seconds or reduce duration_minutes."
        )

    window_start = anchor - timedelta(seconds=past_seconds)
    offsets = np.arange(num_steps, dtype=np.float64) * float(step)
    if offsets[-1] < total_seconds and len(offsets) < settings.max_orbit_points:
        offsets = np.append(offsets, total_seconds)

    errors, itrs, velocities, _ = propagate_itrs_offsets(satellite, window_start, offsets)
    locations = itrs.earth_location
    lons_qty, lats_qty, alts_qty = locations.to_geodetic()
    lons = lons_qty.to_value(u.deg)
    lats = lats_qty.to_value(u.deg)
    alts = alts_qty.to_value(u.km)

    element_freshness = assess_element_freshness(gp_data, at_time=anchor)
    freshness_summary, warnings = build_freshness_summary(record, element_freshness)

    points: list[dict[str, Any]] = []
    segments: list[list[list[float]]] = []
    current_segment: list[list[float]] = []
    segment_index = 0
    prev_lon: float | None = None
    first_error_code: int | None = None
    skipped_count = 0

    for idx, offset_sec in enumerate(offsets):
        err_code = int(errors[idx])
        if err_code != 0:
            if first_error_code is None:
                first_error_code = err_code
            skipped_count += 1
            if current_segment:
                segments.append(current_segment)
                current_segment = []
                segment_index += 1
                prev_lon = None
            continue

        lat = float(lats[idx])
        lon = float(lons[idx])
        alt = float(alts[idx])
        if not (math.isfinite(lat) and math.isfinite(lon) and math.isfinite(alt)):
            skipped_count += 1
            continue

        # Split ground track cleanly at antimeridian (+/-180 deg) crossings.
        if prev_lon is not None and abs(lon - prev_lon) > 180.0:
            if current_segment:
                segments.append(current_segment)
                current_segment = []
            segment_index += 1

        sample_time = window_start + timedelta(seconds=float(offset_sec))
        rel_seconds = float(offset_sec) - past_seconds
        speed = math.hypot(*(float(c) for c in velocities[idx]))

        points.append(
            {
                "time_utc": sample_time.isoformat(),
                "offset_seconds": round(rel_seconds, 1),
                "latitude": round(lat, 6),
                "longitude": round(lon, 6),
                "altitude_km": round(alt, 3),
                "speed_km_s": round(speed, 4),
                "segment_index": segment_index,
                "is_future": rel_seconds >= 0.0,
            }
        )
        current_segment.append([round(lon, 6), round(lat, 6)])
        prev_lon = lon

    if current_segment:
        segments.append(current_segment)

    if not points and first_error_code is not None:
        reason = SGP4_ERRORS.get(first_error_code, "Unknown SGP4/SDP4 error")
        raise PropagationError(
            f"SGP4/SDP4 propagation failed for entire orbit window (code {first_error_code}): {reason}",
            error_code=first_error_code,
        )

    if skipped_count > 0:
        reason = SGP4_ERRORS.get(first_error_code or 0, "propagation failure")
        warnings.append(
            f"{skipped_count} orbit sample(s) could not be propagated ({reason}) and were omitted."
        )

    return {
        "norad_id": record.norad_id,
        "satellite": str(gp_data["OBJECT_NAME"]),
        "classification": "predicted_orbital_path",
        "is_measured_telemetry": False,
        "propagation_model": propagation_model_name(satellite),
        "reference_frame": "ITRS / WGS-84 geodetic",
        "time_standard": "UTC",
        "anchor_time_utc": anchor.isoformat(),
        "start_time_utc": window_start.isoformat(),
        "end_time_utc": (window_start + timedelta(seconds=float(offsets[-1]))).isoformat(),
        "duration_minutes": round(total_minutes, 2),
        "step_seconds": step,
        "orbital_period_minutes": round(period_minutes, 4),
        "point_count": len(points),
        "segment_count": len(segments),
        "truncated": skipped_count > 0,
        "points": points,
        "ground_track_segments": segments,
        "data_freshness": freshness_summary,
        "warnings": warnings,
        "disclaimer": PREDICTED_POSITION_DISCLAIMER,
    }
