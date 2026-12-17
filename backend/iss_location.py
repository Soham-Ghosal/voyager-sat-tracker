"""Backwards-compatible ISS position wrapper backed by backend.orbital_engine."""

from datetime import datetime
from pathlib import Path
import sys
from typing import Any

if __package__ in (None, ""):
    _repo_root = str(Path(__file__).resolve().parent.parent)
    if _repo_root not in sys.path:
        sys.path.insert(0, _repo_root)

from backend.iss_data import (
    CachedOrbitalData,
    get_cached_iss_data,
    get_cached_iss_record,
)
from backend.orbital_engine import (
    calculate_satellite_position,
    clear_satrec_cache,
    configure_iers,
)


def calculate_iss_position(
    iss_data: dict[str, Any], *, at_time: datetime | None = None
) -> dict[str, Any]:
    """Propagate a validated ISS GP/OMM record to legacy geographic dict format."""
    result = calculate_satellite_position(iss_data, at_time=at_time)
    return {
        "satellite": result["satellite"],
        "norad_id": result["norad_id"],
        "time_utc": result["time_utc"],
        "latitude": result["latitude"],
        "longitude": result["longitude"],
        "altitude_km": result["altitude_km"],
        "velocity": result["velocity"],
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


__all__ = [
    "calculate_iss_position",
    "clear_satrec_cache",
    "configure_iers",
    "get_iss_position",
    "get_iss_position_with_status",
]
