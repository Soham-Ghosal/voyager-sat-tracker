"""ISS orbital propagation (SGP4) and TEME-to-ITRS coordinate conversion."""

from datetime import datetime, timezone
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
from sgp4 import omm
from sgp4.api import SGP4_ERRORS, Satrec, jday

if __package__ in (None, ""):
    _repo_root = str(Path(__file__).resolve().parent.parent)
    if _repo_root not in sys.path:
        sys.path.insert(0, _repo_root)

from backend.config import settings
from backend.iss_data import (
    CachedOrbitalData,
    InvalidOrbitalDataError,
    get_cached_iss_data,
    get_cached_iss_record,
)

logger = logging.getLogger("voyager.iss_location")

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
_cached_satrec_key: tuple[Any, ...] | None = None
_cached_satrec: Satrec | None = None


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


def _get_satrec(iss_data: dict[str, Any]) -> Satrec:
    """Return a cached Satrec initialized from the given GP/OMM dictionary."""
    global _cached_satrec_key, _cached_satrec

    key = tuple(iss_data.get(field) for field in _SATREC_KEY_FIELDS)
    with _satrec_lock:
        if _cached_satrec is not None and _cached_satrec_key == key:
            return _cached_satrec

        satellite = Satrec()
        try:
            omm.initialize(satellite, iss_data)
        except Exception as error:
            raise InvalidOrbitalDataError(
                f"Failed to initialize SGP4 model from orbital elements: {error}"
            ) from error

        _cached_satrec_key = key
        _cached_satrec = satellite
        return satellite


def clear_satrec_cache() -> None:
    """Clear the cached SGP4 Satrec instance (primarily for tests)."""
    global _cached_satrec_key, _cached_satrec
    with _satrec_lock:
        _cached_satrec_key = None
        _cached_satrec = None


def _normalize_utc(at_time: datetime | None) -> datetime:
    if at_time is None:
        return datetime.now(timezone.utc)
    if at_time.tzinfo is None:
        return at_time.replace(tzinfo=timezone.utc)
    return at_time.astimezone(timezone.utc)


def calculate_iss_position(
    iss_data: dict[str, Any], *, at_time: datetime | None = None
) -> dict[str, Any]:
    """Propagate a validated GP/OMM record to geographic coordinates at UTC time."""
    satellite = _get_satrec(iss_data)

    now = _normalize_utc(at_time)
    observation_time = Time(now, scale="utc")

    jd, fr = jday(
        now.year,
        now.month,
        now.day,
        now.hour,
        now.minute,
        now.second + now.microsecond / 1_000_000,
    )

    error_code, position, velocity = satellite.sgp4(jd, fr)
    if error_code != 0:
        reason = SGP4_ERRORS.get(error_code, "Unknown SGP4 error")
        raise RuntimeError(f"SGP4 propagation failed (code {error_code}): {reason}")

    x, y, z = (float(coord) for coord in position)
    vel = [float(component) for component in velocity]
    if not all(math.isfinite(val) for val in (x, y, z, *vel)):
        raise RuntimeError("SGP4 produced non-finite position or velocity values.")

    teme_position = TEME(
        CartesianRepresentation(x * u.km, y * u.km, z * u.km),
        obstime=observation_time,
    )
    itrs_position = teme_position.transform_to(ITRS(obstime=observation_time))

    location = itrs_position.earth_location
    longitude_qty, latitude_qty, altitude_qty = location.to_geodetic()

    latitude = float(latitude_qty.to_value(u.deg))
    longitude = float(longitude_qty.to_value(u.deg))
    altitude_km = float(altitude_qty.to_value(u.km))

    if not all(math.isfinite(val) for val in (latitude, longitude, altitude_km)):
        raise RuntimeError("Coordinate transform produced non-finite geodetic values.")
    if not (-90.0 <= latitude <= 90.0) or not (-180.0 <= longitude <= 180.0):
        raise RuntimeError(
            f"Coordinate transform produced out-of-range coordinates: lat={latitude}, lon={longitude}"
        )

    norad_id = int(iss_data.get("NORAD_CAT_ID", 25544))

    return {
        "satellite": str(iss_data.get("OBJECT_NAME", "ISS (ZARYA)")),
        "norad_id": norad_id,
        "time_utc": now.isoformat(),
        "latitude": latitude,
        "longitude": longitude,
        "altitude_km": altitude_km,
        # Velocity components remain in the SGP4 TEME frame (km/s) for API compatibility.
        "velocity": vel,
    }


def get_iss_position(at_time: datetime | None = None) -> dict[str, Any]:
    """Calculate the current ISS geographic position using cached GP orbital data."""
    iss_data = get_cached_iss_data()
    return calculate_iss_position(iss_data, at_time=at_time)


def get_iss_position_with_status(
    at_time: datetime | None = None,
) -> tuple[dict[str, Any], CachedOrbitalData]:
    """Calculate the ISS position and return it alongside orbital cache status."""
    record = get_cached_iss_record()
    position = calculate_iss_position(record.data, at_time=at_time)
    return position, record
