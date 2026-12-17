"""CelesTrak GP orbital data retrieval, validation, and thread-safe caching."""

from dataclasses import dataclass
from datetime import datetime, timezone
import logging
import math
from pathlib import Path
import sys
import threading
import time
from typing import Any

import requests

if __package__ in (None, ""):
    _repo_root = str(Path(__file__).resolve().parent.parent)
    if _repo_root not in sys.path:
        sys.path.insert(0, _repo_root)

from backend.config import settings

logger = logging.getLogger("voyager.iss_data")

REQUIRED_FIELDS = (
    "OBJECT_NAME",
    "OBJECT_ID",
    "NORAD_CAT_ID",
    "EPOCH",
    "INCLINATION",
    "ECCENTRICITY",
    "MEAN_MOTION",
    "RA_OF_ASC_NODE",
    "ARG_OF_PERICENTER",
    "MEAN_ANOMALY",
)

NUMERIC_FIELDS = (
    "INCLINATION",
    "ECCENTRICITY",
    "MEAN_MOTION",
    "RA_OF_ASC_NODE",
    "ARG_OF_PERICENTER",
    "MEAN_ANOMALY",
)

# Retained for backwards compatibility with callers reading CACHE_DURATION.
CACHE_DURATION = settings.cache_duration_seconds
STALE_CACHE_MAX_AGE = settings.stale_cache_max_age_seconds
FAILURE_RETRY_SECONDS = settings.failure_retry_seconds


class OrbitalDataError(RuntimeError):
    """Base error for ISS orbital data retrieval and validation failures."""


class UpstreamUnavailableError(OrbitalDataError):
    """Raised when CelesTrak cannot be reached or returns an unavailable status."""


class InvalidOrbitalDataError(OrbitalDataError):
    """Raised when CelesTrak returns malformed or incomplete orbital data."""


@dataclass(frozen=True)
class CachedOrbitalData:
    """Validated GP orbital data paired with cache freshness metadata."""

    data: dict[str, Any]
    fetched_at_utc: str
    age_seconds: float
    is_stale: bool
    warning: str | None = None


_session = requests.Session()
_session.headers.update(
    {
        "User-Agent": settings.user_agent,
        "Accept": "application/json",
    }
)

_cache_lock = threading.Lock()
_cached_iss_data: dict[str, Any] | None = None
_cache_monotonic: float = 0.0
_cache_fetched_at_utc: str | None = None
_next_retry_monotonic: float = 0.0
_last_error_message: str | None = None
_last_error_at_utc: str | None = None


def validate_iss_record(record: Any) -> dict[str, Any]:
    """Validate that a CelesTrak GP record contains usable, finite orbital fields."""
    if not isinstance(record, dict):
        raise InvalidOrbitalDataError("CelesTrak satellite record must be a JSON object.")

    missing = [field for field in REQUIRED_FIELDS if record.get(field) in (None, "")]
    if missing:
        raise InvalidOrbitalDataError(
            f"CelesTrak satellite record is missing required fields: {', '.join(missing)}."
        )

    normalized = dict(record)

    try:
        norad_id = int(normalized["NORAD_CAT_ID"])
    except (TypeError, ValueError) as error:
        raise InvalidOrbitalDataError("NORAD_CAT_ID must be an integer.") from error
    if norad_id <= 0:
        raise InvalidOrbitalDataError("NORAD_CAT_ID must be positive.")
    normalized["NORAD_CAT_ID"] = norad_id

    for field in NUMERIC_FIELDS:
        try:
            value = float(normalized[field])
        except (TypeError, ValueError) as error:
            raise InvalidOrbitalDataError(f"Orbital field {field} must be numeric.") from error
        if not math.isfinite(value):
            raise InvalidOrbitalDataError(f"Orbital field {field} must be finite.")
        normalized[field] = value

    if normalized["MEAN_MOTION"] <= 0:
        raise InvalidOrbitalDataError("MEAN_MOTION must be greater than zero.")
    if not (0.0 <= normalized["ECCENTRICITY"] < 1.0):
        raise InvalidOrbitalDataError("ECCENTRICITY must be in the range [0, 1).")
    if not (0.0 <= normalized["INCLINATION"] <= 180.0):
        raise InvalidOrbitalDataError("INCLINATION must be in the range [0, 180].")

    normalized["OBJECT_NAME"] = str(normalized["OBJECT_NAME"]).strip()
    normalized["OBJECT_ID"] = str(normalized["OBJECT_ID"]).strip()
    normalized["EPOCH"] = str(normalized["EPOCH"]).strip()

    return normalized


def get_iss_data() -> dict[str, Any]:
    """
    Retrieve the latest available ISS orbital data directly from CelesTrak.
    Returns the validated first satellite record as a Python dictionary.
    """
    url = settings.celestrak_url
    timeout = (settings.request_connect_timeout, settings.request_read_timeout)

    try:
        response = _session.get(url, timeout=timeout)
        response.raise_for_status()
    except requests.Timeout as error:
        raise UpstreamUnavailableError(
            "Timed out while retrieving ISS orbital data from CelesTrak."
        ) from error
    except requests.HTTPError as error:
        status_code = error.response.status_code if error.response is not None else "unknown"
        raise UpstreamUnavailableError(
            f"CelesTrak returned HTTP status {status_code}."
        ) from error
    except requests.RequestException as error:
        raise UpstreamUnavailableError(
            f"Unable to reach CelesTrak: {error}"
        ) from error

    try:
        payload = response.json()
    except ValueError as error:
        raise InvalidOrbitalDataError(
            "CelesTrak returned a non-JSON response."
        ) from error

    if not isinstance(payload, list) or len(payload) == 0:
        raise InvalidOrbitalDataError(
            "CelesTrak returned empty or unexpected satellite data."
        )

    return validate_iss_record(payload[0])


def _stale_fallback_if_allowed(now_monotonic: float, error_summary: str) -> CachedOrbitalData | None:
    if _cached_iss_data is None or _cache_fetched_at_utc is None:
        return None
    age = max(0.0, now_monotonic - _cache_monotonic)
    if age > STALE_CACHE_MAX_AGE:
        return None
    return CachedOrbitalData(
        data=dict(_cached_iss_data),
        fetched_at_utc=_cache_fetched_at_utc,
        age_seconds=round(age, 1),
        is_stale=True,
        warning=error_summary,
    )


def get_cached_iss_record(*, force_refresh: bool = False) -> CachedOrbitalData:
    """
    Return cached ISS orbital data with thread-safe deduplication,
    failure retry backoff, and stale-cache fallback during upstream outages.
    """
    global _cached_iss_data, _cache_monotonic, _cache_fetched_at_utc
    global _next_retry_monotonic, _last_error_message, _last_error_at_utc

    with _cache_lock:
        now = time.monotonic()

        if (
            not force_refresh
            and _cached_iss_data is not None
            and _cache_fetched_at_utc is not None
            and (now - _cache_monotonic) < CACHE_DURATION
        ):
            return CachedOrbitalData(
                data=dict(_cached_iss_data),
                fetched_at_utc=_cache_fetched_at_utc,
                age_seconds=round(max(0.0, now - _cache_monotonic), 1),
                is_stale=False,
            )

        if not force_refresh and now < _next_retry_monotonic:
            warning = (
                "CelesTrak is temporarily unavailable. "
                "Using previously fetched orbital elements until the next retry."
            )
            fallback = _stale_fallback_if_allowed(now, warning)
            if fallback is not None:
                return fallback
            raise UpstreamUnavailableError(
                _last_error_message or "CelesTrak is temporarily unavailable."
            )

        try:
            fresh_data = get_iss_data()
        except OrbitalDataError as error:
            failed_at = time.monotonic()
            safe_error = (
                "Received invalid orbital data from CelesTrak."
                if isinstance(error, InvalidOrbitalDataError)
                else "CelesTrak is temporarily unavailable."
            )
            _last_error_message = safe_error
            _last_error_at_utc = datetime.now(timezone.utc).isoformat()
            _next_retry_monotonic = failed_at + FAILURE_RETRY_SECONDS

            warning = (
                "CelesTrak is temporarily unavailable. "
                "Propagating from the most recent cached orbital elements."
            )
            fallback = _stale_fallback_if_allowed(failed_at, warning)
            if fallback is not None:
                logger.warning(
                    "CelesTrak refresh failed (%s); serving stale cache (age=%.0fs).",
                    error,
                    fallback.age_seconds,
                )
                return fallback

            logger.error("CelesTrak fetch failed with no usable cache: %s", error)
            raise

        fetched_monotonic = time.monotonic()
        fetched_utc = datetime.now(timezone.utc).isoformat()
        _cached_iss_data = dict(fresh_data)
        _cache_monotonic = fetched_monotonic
        _cache_fetched_at_utc = fetched_utc
        _next_retry_monotonic = 0.0
        _last_error_message = None
        _last_error_at_utc = None

        logger.info(
            "Refreshed ISS GP orbital data from CelesTrak (epoch=%s, norad_id=%s).",
            fresh_data["EPOCH"],
            fresh_data["NORAD_CAT_ID"],
        )

        return CachedOrbitalData(
            data=dict(_cached_iss_data),
            fetched_at_utc=fetched_utc,
            age_seconds=0.0,
            is_stale=False,
        )


def get_cached_iss_data(*, force_refresh: bool = False) -> dict[str, Any]:
    """Return a copy of the cached ISS GP orbital record dictionary."""
    return get_cached_iss_record(force_refresh=force_refresh).data


def get_cache_status() -> dict[str, Any]:
    """Return lightweight cache diagnostics without making network requests."""
    with _cache_lock:
        if _cached_iss_data is None or _cache_fetched_at_utc is None:
            return {
                "populated": False,
                "stale": False,
                "age_seconds": None,
                "fetched_at_utc": None,
                "last_error": _last_error_message,
                "last_error_at_utc": _last_error_at_utc,
            }
        age = max(0.0, time.monotonic() - _cache_monotonic)
        return {
            "populated": True,
            "stale": age >= CACHE_DURATION,
            "age_seconds": round(age, 1),
            "fetched_at_utc": _cache_fetched_at_utc,
            "last_error": _last_error_message,
            "last_error_at_utc": _last_error_at_utc,
        }


def clear_iss_cache() -> None:
    """Reset the in-memory orbital data cache and retry cooldown (primarily for tests)."""
    global _cached_iss_data, _cache_monotonic, _cache_fetched_at_utc
    global _next_retry_monotonic, _last_error_message, _last_error_at_utc

    with _cache_lock:
        _cached_iss_data = None
        _cache_monotonic = 0.0
        _cache_fetched_at_utc = None
        _next_retry_monotonic = 0.0
        _last_error_message = None
        _last_error_at_utc = None
