"""Backwards-compatible ISS orbital data wrapper backed by backend.orbital_data."""

from pathlib import Path
import sys
import time
from typing import Any

if __package__ in (None, ""):
    _repo_root = str(Path(__file__).resolve().parent.parent)
    if _repo_root not in sys.path:
        sys.path.insert(0, _repo_root)

from backend.config import settings
from backend.orbital_data import (
    CachedOrbitalData,
    ISS_NORAD_ID,
    InvalidOrbitalDataError,
    NUMERIC_FIELDS,
    OrbitalDataError,
    REQUIRED_FIELDS,
    SatelliteDataNotFoundError,
    UpstreamUnavailableError,
    default_store,
    validate_gp_record,
)

# Retained for backwards compatibility with callers and tests reading module constants.
CACHE_DURATION = settings.cache_duration_seconds
STALE_CACHE_MAX_AGE = settings.stale_cache_max_age_seconds
FAILURE_RETRY_SECONDS = settings.failure_retry_seconds

# Share the underlying HTTP session with the multi-satellite orbital data store.
_session = default_store.session


def validate_iss_record(record: Any) -> dict[str, Any]:
    """Validate that a CelesTrak GP record contains usable, finite ISS orbital fields."""
    return validate_gp_record(record)


def get_iss_data() -> dict[str, Any]:
    """Retrieve the latest available ISS (NORAD 25544) orbital data from CelesTrak."""
    return default_store.fetch_gp_record(ISS_NORAD_ID)


def get_cached_iss_record(*, force_refresh: bool = False) -> CachedOrbitalData:
    """Return cached ISS orbital data from the shared multi-satellite store."""
    return default_store.get_cached_record(
        ISS_NORAD_ID,
        force_refresh=force_refresh,
        fetcher=lambda _norad_id: get_iss_data(),
        cache_duration=CACHE_DURATION,
        stale_max_age=STALE_CACHE_MAX_AGE,
        failure_retry=FAILURE_RETRY_SECONDS,
        clock=time.monotonic,
    )


def get_cached_iss_data(*, force_refresh: bool = False) -> dict[str, Any]:
    """Return a copy of the cached ISS GP orbital record dictionary."""
    return get_cached_iss_record(force_refresh=force_refresh).data


def get_cache_status() -> dict[str, Any]:
    """Return lightweight ISS cache diagnostics without making network requests."""
    return default_store.get_status(
        ISS_NORAD_ID,
        cache_duration=CACHE_DURATION,
        clock=time.monotonic,
    )


def clear_iss_cache() -> None:
    """Reset the cached ISS orbital data entry and retry cooldown."""
    default_store.clear(ISS_NORAD_ID)


__all__ = [
    "CACHE_DURATION",
    "CachedOrbitalData",
    "FAILURE_RETRY_SECONDS",
    "InvalidOrbitalDataError",
    "NUMERIC_FIELDS",
    "OrbitalDataError",
    "REQUIRED_FIELDS",
    "STALE_CACHE_MAX_AGE",
    "SatelliteDataNotFoundError",
    "UpstreamUnavailableError",
    "clear_iss_cache",
    "get_cache_status",
    "get_cached_iss_data",
    "get_cached_iss_record",
    "get_iss_data",
    "validate_iss_record",
]
