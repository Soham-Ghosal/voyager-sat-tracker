"""Ground-station satellite pass prediction using SGP4/SDP4 and Astropy AltAz."""

from datetime import datetime, timedelta
import math
from pathlib import Path
import sys
from typing import Any

from astropy import units as u
from astropy.coordinates import AltAz, EarthLocation, ITRS
import numpy as np
from sgp4.api import SGP4_ERRORS, Satrec

if __package__ in (None, ""):
    _repo_root = str(Path(__file__).resolve().parent.parent)
    if _repo_root not in sys.path:
        sys.path.insert(0, _repo_root)

from backend.config import settings
from backend.orbital_data import CachedOrbitalData
from backend.orbital_engine import (
    MINUTES_PER_DAY,
    SECONDS_PER_DAY,
    PropagationError,
    assess_element_freshness,
    build_freshness_summary,
    get_satrec,
    normalize_utc,
    propagate_itrs_offsets,
    propagation_model_name,
)

REFINEMENT_PRECISION_SECONDS = 0.5
_GOLDEN_RATIO_CONJUGATE = (math.sqrt(5.0) - 1.0) / 2.0


def _choose_coarse_step_seconds(period_minutes: float) -> float:
    """Choose a coarse sampling step scaled to orbital period to balance speed and sensitivity."""
    if period_minutes < 120.0:
        return 20.0
    if period_minutes < 225.0:
        return 45.0
    if period_minutes < 1000.0:
        return 300.0
    return 600.0


def _compute_topocentric(
    satellite: Satrec,
    start_time_utc: datetime,
    offsets_seconds: np.ndarray,
    observer: EarthLocation,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """
    Compute geometric topocentric (elevation_deg, azimuth_deg, range_km) for offset times.
    Atmospheric refraction is intentionally disabled (pressure = 0 hPa).
    """
    errors, itrs, _, obs_times = propagate_itrs_offsets(satellite, start_time_utc, offsets_seconds)
    obs_cart = observer.get_itrs(obstime=obs_times).cartesian
    topocentric = ITRS(itrs.cartesian - obs_cart, obstime=obs_times, location=observer)
    altaz_frame = AltAz(obstime=obs_times, location=observer, pressure=0.0 * u.hPa)
    altaz = topocentric.transform_to(altaz_frame)

    elevations = np.asarray(altaz.alt.to_value(u.deg), dtype=np.float64)
    azimuths = np.asarray(altaz.az.to_value(u.deg), dtype=np.float64) % 360.0
    ranges_km = np.asarray(altaz.distance.to_value(u.km), dtype=np.float64)
    return errors, elevations, azimuths, ranges_km


def _refine_crossings_batched(
    satellite: Satrec,
    start_time_utc: datetime,
    observer: EarthLocation,
    lo_offsets: np.ndarray,
    hi_offsets: np.ndarray,
    rising_mask: np.ndarray,
    min_elevation_deg: float,
    coarse_step_seconds: float,
) -> np.ndarray:
    """Refine AOS/LOS threshold crossings in parallel via vectorized bisection."""
    if len(lo_offsets) == 0:
        return np.array([], dtype=np.float64)

    lo = lo_offsets.astype(np.float64).copy()
    hi = hi_offsets.astype(np.float64).copy()
    iterations = min(
        14,
        max(1, int(math.ceil(math.log2(max(coarse_step_seconds, 1.0) / REFINEMENT_PRECISION_SECONDS)))),
    )

    for _ in range(iterations):
        mid = 0.5 * (lo + hi)
        errors, elev, _, _ = _compute_topocentric(satellite, start_time_utc, mid, observer)
        valid = (errors == 0) & np.isfinite(elev)
        above = valid & (elev >= min_elevation_deg)
        move_hi = np.where(rising_mask, above, ~above)
        hi = np.where(move_hi, mid, hi)
        lo = np.where(move_hi, lo, mid)

    return np.where(rising_mask, hi, lo)


def _refine_peaks_batched(
    satellite: Satrec,
    start_time_utc: datetime,
    observer: EarthLocation,
    left_bounds: np.ndarray,
    right_bounds: np.ndarray,
) -> np.ndarray:
    """Refine TCA (maximum elevation) times in parallel via vectorized golden-section search."""
    if len(left_bounds) == 0:
        return np.array([], dtype=np.float64)

    a = left_bounds.astype(np.float64).copy()
    b = right_bounds.astype(np.float64).copy()
    span = b - a
    max_span = float(np.max(span)) if len(span) else 0.0
    if max_span <= REFINEMENT_PRECISION_SECONDS:
        return 0.5 * (a + b)

    iterations = min(
        20,
        max(
            1,
            int(math.ceil(math.log(REFINEMENT_PRECISION_SECONDS / max_span) / math.log(_GOLDEN_RATIO_CONJUGATE))),
        ),
    )

    c = b - _GOLDEN_RATIO_CONJUGATE * (b - a)
    d = a + _GOLDEN_RATIO_CONJUGATE * (b - a)
    combined = np.concatenate([c, d])
    err, elev, _, _ = _compute_topocentric(satellite, start_time_utc, combined, observer)
    safe_elev = np.where((err == 0) & np.isfinite(elev), elev, -999.0)
    n = len(a)
    fc = safe_elev[:n]
    fd = safe_elev[n:]

    for _ in range(iterations):
        keep_left = fc >= fd
        b = np.where(keep_left, d, b)
        a = np.where(keep_left, a, c)
        c = b - _GOLDEN_RATIO_CONJUGATE * (b - a)
        d = a + _GOLDEN_RATIO_CONJUGATE * (b - a)
        combined = np.concatenate([c, d])
        err, elev, _, _ = _compute_topocentric(satellite, start_time_utc, combined, observer)
        safe_elev = np.where((err == 0) & np.isfinite(elev), elev, -999.0)
        fc = safe_elev[:n]
        fd = safe_elev[n:]

    return 0.5 * (a + b)


def _format_event(
    start_time_utc: datetime,
    offset_sec: float,
    azimuth_deg: float,
    elevation_deg: float,
    range_km: float,
) -> dict[str, Any]:
    event_time = start_time_utc + timedelta(seconds=float(offset_sec))
    return {
        "time_utc": event_time.isoformat(),
        "azimuth_deg": round(float(azimuth_deg), 2),
        "elevation_deg": round(float(elevation_deg), 2),
        "range_km": round(float(range_km), 3),
    }


def predict_passes(
    record: CachedOrbitalData,
    *,
    latitude: float,
    longitude: float,
    elevation_m: float = 0.0,
    min_elevation_deg: float = 10.0,
    days: float = 2.0,
    max_passes: int = 10,
    start_time: datetime | None = None,
) -> dict[str, Any]:
    """
    Predict geometric line-of-sight satellite passes over a ground observer.
    Explicitly documents calculation assumptions, reference frames, and UTC time standard.
    """
    if days > settings.max_pass_days:
        raise ValueError(f"days ({days}) exceeds maximum allowed window of {settings.max_pass_days}.")

    gp_data = record.data
    satellite = get_satrec(gp_data)
    mean_motion = float(gp_data["MEAN_MOTION"])
    period_minutes = MINUTES_PER_DAY / mean_motion
    model_name = propagation_model_name(satellite)

    window_start = normalize_utc(start_time)
    window_seconds = float(days) * SECONDS_PER_DAY
    window_end = window_start + timedelta(seconds=window_seconds)

    coarse_step = _choose_coarse_step_seconds(period_minutes)
    num_steps = int(math.floor(window_seconds / coarse_step)) + 1
    offsets = np.arange(num_steps, dtype=np.float64) * coarse_step
    if offsets[-1] < window_seconds:
        offsets = np.append(offsets, window_seconds)

    observer = EarthLocation(
        lat=float(latitude) * u.deg,
        lon=float(longitude) * u.deg,
        height=float(elevation_m) * u.m,
    )

    errors, elevations, azimuths, ranges_km = _compute_topocentric(
        satellite, window_start, offsets, observer
    )

    valid_mask = (errors == 0) & np.isfinite(elevations)
    element_freshness = assess_element_freshness(gp_data, at_time=window_start)
    freshness_summary, warnings = build_freshness_summary(record, element_freshness)

    if not np.any(valid_mask):
        first_err = int(errors[0]) if len(errors) else 0
        reason = SGP4_ERRORS.get(first_err, "Unknown SGP4/SDP4 error")
        raise PropagationError(
            f"SGP4/SDP4 propagation failed for entire pass window (code {first_err}): {reason}",
            error_code=first_err,
        )

    invalid_count = int(np.sum(~valid_mask))
    if invalid_count > 0:
        first_err = int(errors[np.argmax(~valid_mask)])
        reason = SGP4_ERRORS.get(first_err, "propagation failure")
        warnings.append(
            f"{invalid_count} coarse sample(s) could not be propagated ({reason}) and were excluded."
        )

    above = valid_mask & (elevations >= float(min_elevation_deg))

    # Extract contiguous index intervals [start_idx, end_idx] where the satellite is above threshold.
    raw_intervals: list[tuple[int, int, bool, bool]] = []
    in_pass = False
    start_idx = 0
    total_len = len(offsets)
    for i in range(total_len):
        if above[i] and not in_pass:
            in_pass = True
            start_idx = i
        elif not above[i] and in_pass:
            in_pass = False
            raw_intervals.append((start_idx, i - 1, start_idx == 0, False))
    if in_pass:
        raw_intervals.append((start_idx, total_len - 1, start_idx == 0, True))

    total_found = len(raw_intervals)
    selected = raw_intervals[: int(max_passes)]
    truncated = total_found > len(selected)

    if total_found == 0:
        visibility_summary = "not_visible_in_window"
        passes_out: list[dict[str, Any]] = []
    else:
        if (
            total_found == 1
            and raw_intervals[0][2]
            and raw_intervals[0][3]
            and np.all(above | ~valid_mask)
        ):
            visibility_summary = "continuously_visible"
        else:
            visibility_summary = "passes_found"

        # Prepare batched crossing brackets for AOS and LOS.
        crossing_lo: list[float] = []
        crossing_hi: list[float] = []
        crossing_rising: list[bool] = []
        aos_slot: list[int | None] = []
        los_slot: list[int | None] = []

        for s_idx, e_idx, at_start, at_end in selected:
            if not at_start and valid_mask[s_idx - 1]:
                aos_slot.append(len(crossing_lo))
                crossing_lo.append(float(offsets[s_idx - 1]))
                crossing_hi.append(float(offsets[s_idx]))
                crossing_rising.append(True)
            else:
                aos_slot.append(None)

            if not at_end and valid_mask[e_idx + 1]:
                los_slot.append(len(crossing_lo))
                crossing_lo.append(float(offsets[e_idx]))
                crossing_hi.append(float(offsets[e_idx + 1]))
                crossing_rising.append(False)
            else:
                los_slot.append(None)

        refined_crossings = _refine_crossings_batched(
            satellite,
            window_start,
            observer,
            np.array(crossing_lo, dtype=np.float64),
            np.array(crossing_hi, dtype=np.float64),
            np.array(crossing_rising, dtype=bool),
            float(min_elevation_deg),
            coarse_step,
        )

        aos_offsets = np.empty(len(selected), dtype=np.float64)
        los_offsets = np.empty(len(selected), dtype=np.float64)
        peak_left = np.empty(len(selected), dtype=np.float64)
        peak_right = np.empty(len(selected), dtype=np.float64)

        for idx, (s_idx, e_idx, _at_start, _at_end) in enumerate(selected):
            aos_t = (
                float(refined_crossings[aos_slot[idx]])
                if aos_slot[idx] is not None
                else float(offsets[s_idx])
            )
            los_t = (
                float(refined_crossings[los_slot[idx]])
                if los_slot[idx] is not None
                else float(offsets[e_idx])
            )
            if los_t < aos_t:
                los_t = aos_t
            aos_offsets[idx] = aos_t
            los_offsets[idx] = los_t

            sub_elev = elevations[s_idx : e_idx + 1]
            peak_rel = int(np.argmax(sub_elev))
            peak_idx = s_idx + peak_rel
            peak_left[idx] = max(aos_t, float(offsets[max(0, peak_idx - 1)]))
            peak_right[idx] = min(los_t, float(offsets[min(total_len - 1, peak_idx + 1)]))

        tca_offsets = _refine_peaks_batched(
            satellite, window_start, observer, peak_left, peak_right
        )
        tca_offsets = np.clip(tca_offsets, aos_offsets, los_offsets)

        # Evaluate exact topocentric metrics for every refined AOS, TCA, and LOS in one batch.
        n_sel = len(selected)
        eval_offsets = np.concatenate([aos_offsets, tca_offsets, los_offsets])
        _, ev_el, ev_az, ev_rng = _compute_topocentric(
            satellite, window_start, eval_offsets, observer
        )

        passes_out = []
        for idx, (_s_idx, _e_idx, at_start, at_end) in enumerate(selected):
            tca_i = n_sel + idx
            los_i = 2 * n_sel + idx
            duration = max(0.0, float(los_offsets[idx] - aos_offsets[idx]))
            passes_out.append(
                {
                    "pass_number": idx + 1,
                    "aos": _format_event(
                        window_start, aos_offsets[idx], ev_az[idx], ev_el[idx], ev_rng[idx]
                    ),
                    "tca": _format_event(
                        window_start, tca_offsets[idx], ev_az[tca_i], ev_el[tca_i], ev_rng[tca_i]
                    ),
                    "los": _format_event(
                        window_start, los_offsets[idx], ev_az[los_i], ev_el[los_i], ev_rng[los_i]
                    ),
                    "duration_seconds": round(duration, 1),
                    "max_elevation_deg": round(float(ev_el[tca_i]), 2),
                    "in_progress_at_start": bool(at_start),
                    "in_progress_at_end": bool(at_end),
                }
            )

    if float(days) > 3.0 and period_minutes < 225.0:
        warnings.append(
            "Pass predictions more than ~3 days ahead for LEO satellites carry growing "
            "along-track timing uncertainty due to unmodeled atmospheric drag variations."
        )

    iers_mode = (
        "Astropy auto-download enabled (fallback to bundled predictive IERS-A if offline)"
        if settings.iers_auto_download
        else "Bundled Astropy predictive IERS-A Earth orientation table (offline-safe, auto-download disabled)"
    )

    return {
        "norad_id": record.norad_id,
        "satellite": str(gp_data["OBJECT_NAME"]),
        "classification": "predicted_pass_schedule",
        "is_measured_telemetry": False,
        "time_standard": "UTC",
        "observer": {
            "latitude": round(float(latitude), 6),
            "longitude": round(float(longitude), 6),
            "elevation_m": round(float(elevation_m), 2),
        },
        "window_start_utc": window_start.isoformat(),
        "window_end_utc": window_end.isoformat(),
        "days": round(float(days), 3),
        "min_elevation_deg": round(float(min_elevation_deg), 2),
        "visibility_summary": visibility_summary,
        "total_passes_found": total_found,
        "returned_passes": len(passes_out),
        "truncated": truncated,
        "passes": passes_out,
        "assumptions": {
            "time_standard": "UTC (Coordinated Universal Time; ISO-8601 timestamps)",
            "propagation_model": model_name,
            "reference_frame": "TEME to ITRS (Earth-Centered, Earth-Fixed) using WGS-84 ellipsoid",
            "elevation_type": "Geometric topocentric elevation (atmospheric refraction not applied; pressure = 0 hPa)",
            "horizon_model": "Idealized unobstructed mathematical horizon at observer elevation (local terrain/buildings excluded)",
            "optical_visibility_modeled": False,
            "optical_visibility_note": "Geometric line-of-sight (RF) passes only; solar illumination, Earth shadow, twilight, and cloud cover are not evaluated.",
            "maneuvers_modeled": False,
            "maneuvers_note": "Assumes unchanged GP orbital elements without unmodeled orbital maneuvers or sudden geomagnetic drag shifts.",
            "coarse_step_seconds": coarse_step,
            "refinement_precision_seconds": REFINEMENT_PRECISION_SECONDS,
            "detection_note": f"Very brief grazing passes shorter than {coarse_step:.0f} s above min_elevation_deg may be missed between coarse samples.",
            "iers_mode": iers_mode,
        },
        "data_freshness": freshness_summary,
        "warnings": warnings,
    }
