"""Multi-satellite CelesTrak GP retrieval, validation, and per-NORAD caching."""

from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import logging
import math
import os
from pathlib import Path
import sys
import threading
import time
from typing import Any, Callable

import requests

if __package__ in (None, ""):
    _repo_root = str(Path(__file__).resolve().parent.parent)
    if _repo_root not in sys.path:
        sys.path.insert(0, _repo_root)

from backend.config import DEFAULT_CELESTRAK_URL, settings

logger = logging.getLogger("voyager.orbital_data")

ISS_NORAD_ID = 25544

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

OPTIONAL_FLOAT_FIELDS = (
    "BSTAR",
    "MEAN_MOTION_DOT",
    "MEAN_MOTION_DDOT",
)


class OrbitalDataError(RuntimeError):
    """Base error for satellite orbital data retrieval and validation failures."""


class UpstreamUnavailableError(OrbitalDataError):
    """Raised when CelesTrak cannot be reached or returns an unavailable status."""


class InvalidOrbitalDataError(OrbitalDataError):
    """Raised when CelesTrak returns malformed or incomplete orbital data."""


class SatelliteDataNotFoundError(OrbitalDataError):
    """Raised when CelesTrak reports no GP orbital elements for a NORAD ID."""


@dataclass(frozen=True)
class CachedOrbitalData:
    """Validated GP orbital data paired with cache freshness metadata."""

    norad_id: int
    data: dict[str, Any]
    fetched_at_utc: str
    age_seconds: float
    is_stale: bool
    warning: str | None = None
    source: str = "CelesTrak GP"


@dataclass
class _CacheEntry:
    lock: threading.Lock
    data: dict[str, Any] | None = None
    monotonic: float = 0.0
    fetched_at_utc: str | None = None
    next_retry_monotonic: float = 0.0
    last_error_message: str | None = None
    last_error_kind: str | None = None
    last_error_at_utc: str | None = None


def parse_gp_epoch_utc(value: Any) -> datetime:
    """Parse a CelesTrak GP EPOCH timestamp strictly as UTC."""
    if value is None:
        raise InvalidOrbitalDataError("EPOCH is missing.")
    raw = str(value).strip()
    if not raw:
        raise InvalidOrbitalDataError("EPOCH is blank.")
    normalized = raw.replace(" ", "T")
    if normalized.endswith(("Z", "z")):
        normalized = normalized[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(normalized)
    except ValueError as error:
        raise InvalidOrbitalDataError(f"Invalid EPOCH timestamp: {raw!r}.") from error
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def validate_gp_record(record: Any, *, expected_norad_id: int | None = None) -> dict[str, Any]:
    """Validate that a CelesTrak GP/OMM record contains usable, finite orbital fields."""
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
    if expected_norad_id is not None and norad_id != expected_norad_id:
        raise InvalidOrbitalDataError(
            f"CelesTrak returned NORAD ID {norad_id}, expected {expected_norad_id}."
        )
    normalized["NORAD_CAT_ID"] = norad_id

    for field in NUMERIC_FIELDS:
        try:
            value = float(normalized[field])
        except (TypeError, ValueError) as error:
            raise InvalidOrbitalDataError(f"Orbital field {field} must be numeric.") from error
        if not math.isfinite(value):
            raise InvalidOrbitalDataError(f"Orbital field {field} must be finite.")
        normalized[field] = value

    for field in OPTIONAL_FLOAT_FIELDS:
        if normalized.get(field) not in (None, ""):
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
    # Ensure EPOCH is a valid UTC timestamp before caching or propagation.
    parse_gp_epoch_utc(normalized["EPOCH"])

    return normalized


def build_gp_url(norad_id: int) -> str:
    """Build the CelesTrak GP JSON URL for a given NORAD catalog ID."""
    if norad_id == ISS_NORAD_ID and settings.celestrak_url != DEFAULT_CELESTRAK_URL:
        return settings.celestrak_url
    return settings.celestrak_gp_url_template.format(norad_id=norad_id)


class OrbitalDataStore:
    """
    Thread-safe multi-satellite GP cache with per-NORAD locking (no cross-satellite
    blocking and no per-satellite stampedes), bounded upstream concurrency,
    monotonic TTL expiration, failure retry cooldown, and stale-cache fallback.
    """

    def __init__(
        self,
        *,
        max_entries: int | None = None,
        max_concurrency: int | None = None,
        disk_cache_path: str | Path | None = None,
        min_upstream_interval: float = 0.0,
    ) -> None:
        self._max_entries = max_entries or settings.cache_max_entries
        self._max_concurrency = max_concurrency or settings.max_upstream_concurrency
        self._min_upstream_interval = max(0.0, float(min_upstream_interval))
        self.disk_cache_path: Path | None = Path(disk_cache_path) if disk_cache_path else None
        self._upstream_semaphore = threading.Semaphore(self._max_concurrency)
        self._pace_lock = threading.Lock()
        self._last_upstream_call_monotonic: float = 0.0
        self._global_retry_lock = threading.Lock()
        self._global_retry_monotonic: float = 0.0
        self._global_last_error: str | None = None
        self._index_lock = threading.Lock()
        self._disk_lock = threading.Lock()
        self._entries: OrderedDict[int, _CacheEntry] = OrderedDict()

        self.session = requests.Session()
        self.session.headers.update(
            {
                "User-Agent": settings.user_agent,
                "Accept": "application/json",
            }
        )

        if self.disk_cache_path is not None:
            self._load_disk_cache()

    def _load_disk_cache(self) -> None:
        path = self.disk_cache_path
        if path is None or not path.is_file():
            return
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except Exception as error:
            logger.warning("Ignoring unreadable GP disk cache %s: %s", path, error)
            return
        if not isinstance(raw, dict):
            return

        now_utc = datetime.now(timezone.utc)
        now_mono = time.monotonic()
        loaded = 0
        for raw_id, item in raw.items():
            if not isinstance(item, dict):
                continue
            try:
                norad_id = int(raw_id)
                fetched_at_utc = str(item["fetched_at_utc"])
                fetched_dt = parse_gp_epoch_utc(fetched_at_utc)
                validated = validate_gp_record(item.get("data"), expected_norad_id=norad_id)
            except Exception:
                continue
            elapsed = max(0.0, (now_utc - fetched_dt).total_seconds())
            if elapsed > settings.stale_cache_max_age_seconds:
                continue
            entry = self._get_or_create_entry(norad_id)
            entry.data = validated
            entry.fetched_at_utc = fetched_dt.isoformat()
            entry.monotonic = now_mono - elapsed
            loaded += 1
        if loaded:
            logger.info("Loaded %d cached GP orbital record(s) from %s.", loaded, path)

    def _save_disk_cache(self) -> None:
        path = self.disk_cache_path
        if path is None:
            return
        with self._index_lock:
            snapshot_items = list(self._entries.items())
        payload: dict[str, dict[str, Any]] = {}
        for norad_id, entry in snapshot_items:
            if entry.data is not None and entry.fetched_at_utc is not None:
                payload[str(norad_id)] = {
                    "fetched_at_utc": entry.fetched_at_utc,
                    "data": dict(entry.data),
                }
        with self._disk_lock:
            try:
                path.parent.mkdir(parents=True, exist_ok=True)
                tmp_path = path.with_suffix(path.suffix + ".tmp")
                tmp_path.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
                os.replace(tmp_path, path)
            except OSError as error:
                logger.warning("Failed to persist GP disk cache to %s: %s", path, error)

    def _pace_upstream(self) -> None:
        if self._min_upstream_interval <= 0.0:
            return
        with self._pace_lock:
            now = time.monotonic()
            wait = self._min_upstream_interval - (now - self._last_upstream_call_monotonic)
            if wait > 0.0:
                time.sleep(wait)
            self._last_upstream_call_monotonic = time.monotonic()

    def _get_or_create_entry(self, norad_id: int) -> _CacheEntry:
        with self._index_lock:
            entry = self._entries.get(norad_id)
            if entry is not None:
                self._entries.move_to_end(norad_id)
                return entry
            entry = _CacheEntry(lock=threading.Lock())
            self._entries[norad_id] = entry
            self._evict_unlocked(protected_id=norad_id)
            return entry

    def _evict_unlocked(self, *, protected_id: int) -> None:
        if len(self._entries) <= self._max_entries:
            return
        candidates = [cid for cid in self._entries if cid != protected_id and cid != ISS_NORAD_ID]
        for candidate_id in candidates:
            if len(self._entries) <= self._max_entries:
                break
            candidate = self._entries[candidate_id]
            if not candidate.lock.locked():
                del self._entries[candidate_id]

    def fetch_gp_record(self, norad_id: int) -> dict[str, Any]:
        """Fetch and validate a single satellite's GP JSON record directly from CelesTrak."""
        url = build_gp_url(norad_id)
        timeout = (settings.request_connect_timeout, settings.request_read_timeout)

        with self._upstream_semaphore:
            self._pace_upstream()
            try:
                response = self.session.get(url, timeout=timeout)
                response.raise_for_status()
            except requests.Timeout as error:
                raise UpstreamUnavailableError(
                    f"Timed out retrieving GP data for NORAD {norad_id} from CelesTrak."
                ) from error
            except requests.HTTPError as error:
                status_code = error.response.status_code if error.response is not None else "unknown"
                if status_code == 404:
                    raise SatelliteDataNotFoundError(
                        f"No GP orbital data found for NORAD ID {norad_id}."
                    ) from error
                raise UpstreamUnavailableError(
                    f"CelesTrak returned HTTP status {status_code} for NORAD {norad_id}."
                ) from error
            except requests.RequestException as error:
                raise UpstreamUnavailableError(
                    f"Unable to reach CelesTrak for NORAD {norad_id}: {error}"
                ) from error

        raw_text = getattr(response, "text", None)
        if isinstance(raw_text, str) and "no gp data found" in raw_text.lower():
            raise SatelliteDataNotFoundError(
                f"No GP orbital data found for NORAD ID {norad_id} on CelesTrak."
            )

        try:
            payload = response.json()
        except ValueError as error:
            raise InvalidOrbitalDataError(
                f"CelesTrak returned a non-JSON response for NORAD {norad_id}."
            ) from error

        if isinstance(payload, list) and len(payload) == 0:
            raise InvalidOrbitalDataError(
                f"CelesTrak returned empty satellite data for NORAD {norad_id}."
            )

        if not isinstance(payload, list):
            raise InvalidOrbitalDataError(
                f"CelesTrak returned unexpected JSON structure for NORAD {norad_id}."
            )

        return validate_gp_record(payload[0], expected_norad_id=norad_id)

    @staticmethod
    def _stale_fallback(
        norad_id: int,
        entry: _CacheEntry,
        now_monotonic: float,
        stale_max_age: float,
        warning: str,
    ) -> CachedOrbitalData | None:
        if entry.data is None or entry.fetched_at_utc is None:
            return None
        age = max(0.0, now_monotonic - entry.monotonic)
        if age > stale_max_age:
            return None
        return CachedOrbitalData(
            norad_id=norad_id,
            data=dict(entry.data),
            fetched_at_utc=entry.fetched_at_utc,
            age_seconds=round(age, 1),
            is_stale=True,
            warning=warning,
        )

    def get_cached_record(
        self,
        norad_id: int,
        *,
        force_refresh: bool = False,
        fetcher: Callable[[int], dict[str, Any]] | None = None,
        cache_duration: float | None = None,
        stale_max_age: float | None = None,
        failure_retry: float | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> CachedOrbitalData:
        """Return cached GP orbital data for a NORAD ID, refreshing safely when needed."""
        ttl = settings.cache_duration_seconds if cache_duration is None else cache_duration
        max_stale = (
            settings.stale_cache_max_age_seconds if stale_max_age is None else stale_max_age
        )
        retry_cooldown = (
            settings.failure_retry_seconds if failure_retry is None else failure_retry
        )
        fetch_fn = fetcher or self.fetch_gp_record

        entry = self._get_or_create_entry(norad_id)
        with entry.lock:
            now = clock()

            if (
                not force_refresh
                and entry.data is not None
                and entry.fetched_at_utc is not None
                and (now - entry.monotonic) < ttl
            ):
                return CachedOrbitalData(
                    norad_id=norad_id,
                    data=dict(entry.data),
                    fetched_at_utc=entry.fetched_at_utc,
                    age_seconds=round(max(0.0, now - entry.monotonic), 1),
                    is_stale=False,
                )

            with self._global_retry_lock:
                global_cooldown_until = self._global_retry_monotonic
                global_last_err = self._global_last_error

            if not force_refresh and (now < entry.next_retry_monotonic or now < global_cooldown_until):
                warning = (
                    "CelesTrak is temporarily unavailable. "
                    "Using previously fetched orbital elements until the next retry."
                )
                fallback = self._stale_fallback(norad_id, entry, now, max_stale, warning)
                if fallback is not None:
                    return fallback
                if now < entry.next_retry_monotonic and entry.last_error_kind == "not_found":
                    raise SatelliteDataNotFoundError(
                        entry.last_error_message
                        or f"No GP orbital data found for NORAD ID {norad_id}."
                    )
                raise UpstreamUnavailableError(
                    entry.last_error_message or global_last_err or "CelesTrak is temporarily unavailable."
                )

            try:
                fresh_data = fetch_fn(norad_id)
            except SatelliteDataNotFoundError as error:
                failed_at = clock()
                entry.last_error_message = f"No GP orbital data found for NORAD ID {norad_id}."
                entry.last_error_kind = "not_found"
                entry.last_error_at_utc = datetime.now(timezone.utc).isoformat()
                entry.next_retry_monotonic = failed_at + retry_cooldown
                logger.warning("No CelesTrak GP data found for NORAD %d: %s", norad_id, error)
                raise
            except OrbitalDataError as error:
                failed_at = clock()
                is_invalid = isinstance(error, InvalidOrbitalDataError)
                safe_error = (
                    "Received invalid orbital data from CelesTrak."
                    if is_invalid
                    else "CelesTrak is temporarily unavailable."
                )
                entry.last_error_message = safe_error
                entry.last_error_kind = "invalid" if is_invalid else "upstream"
                entry.last_error_at_utc = datetime.now(timezone.utc).isoformat()
                entry.next_retry_monotonic = failed_at + retry_cooldown
                if not is_invalid and retry_cooldown > 0:
                    with self._global_retry_lock:
                        self._global_retry_monotonic = max(
                            self._global_retry_monotonic, failed_at + retry_cooldown
                        )
                        self._global_last_error = safe_error

                warning = (
                    "CelesTrak is temporarily unavailable. "
                    "Propagating from the most recent cached orbital elements."
                )
                fallback = self._stale_fallback(norad_id, entry, failed_at, max_stale, warning)
                if fallback is not None:
                    logger.warning(
                        "CelesTrak refresh failed for NORAD %d (%s); serving stale cache (age=%.0fs).",
                        norad_id,
                        error,
                        fallback.age_seconds,
                    )
                    return fallback

                logger.error(
                    "CelesTrak fetch failed for NORAD %d with no usable cache: %s",
                    norad_id,
                    error,
                )
                raise

            fetched_monotonic = clock()
            fetched_utc = datetime.now(timezone.utc).isoformat()
            entry.data = dict(fresh_data)
            entry.monotonic = fetched_monotonic
            entry.fetched_at_utc = fetched_utc
            entry.next_retry_monotonic = 0.0
            entry.last_error_message = None
            entry.last_error_kind = None
            entry.last_error_at_utc = None
            with self._global_retry_lock:
                self._global_retry_monotonic = 0.0
                self._global_last_error = None

        self._save_disk_cache()

        logger.info(
                "Refreshed GP orbital data from CelesTrak (norad_id=%d, name=%s, epoch=%s).",
                norad_id,
                fresh_data["OBJECT_NAME"],
                fresh_data["EPOCH"],
            )

        return CachedOrbitalData(
            norad_id=norad_id,
            data=dict(fresh_data),
            fetched_at_utc=fetched_utc,
            age_seconds=0.0,
            is_stale=False,
        )

    def get_cached_records_batch(
        self,
        norad_ids: list[int],
        *,
        fetcher: Callable[[int], dict[str, Any]] | None = None,
    ) -> tuple[dict[int, CachedOrbitalData], dict[int, Exception]]:
        """
        Retrieve cached/fresh GP records for multiple NORAD IDs concurrently.
        Returns (records_by_id, errors_by_id) without failing the whole batch on one error.
        """
        unique_ids = list(dict.fromkeys(norad_ids))
        if not unique_ids:
            return {}, {}

        if len(unique_ids) == 1:
            nid = unique_ids[0]
            try:
                return {nid: self.get_cached_record(nid, fetcher=fetcher)}, {}
            except Exception as error:
                return {}, {nid: error}

        records: dict[int, CachedOrbitalData] = {}
        errors: dict[int, Exception] = {}
        workers = min(len(unique_ids), self._max_concurrency)

        with ThreadPoolExecutor(max_workers=workers) as pool:
            future_map = {
                pool.submit(self.get_cached_record, nid, fetcher=fetcher): nid
                for nid in unique_ids
            }
            for future in as_completed(future_map):
                nid = future_map[future]
                try:
                    records[nid] = future.result()
                except Exception as error:
                    errors[nid] = error

        return records, errors

    def get_status(
        self,
        norad_id: int,
        *,
        cache_duration: float | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> dict[str, Any]:
        """Return lightweight cache diagnostics for one NORAD ID without network calls."""
        ttl = settings.cache_duration_seconds if cache_duration is None else cache_duration
        with self._index_lock:
            entry = self._entries.get(norad_id)
        if entry is None:
            return {
                "populated": False,
                "stale": False,
                "age_seconds": None,
                "fetched_at_utc": None,
                "last_error": None,
                "last_error_at_utc": None,
            }
        with entry.lock:
            if entry.data is None or entry.fetched_at_utc is None:
                return {
                    "populated": False,
                    "stale": False,
                    "age_seconds": None,
                    "fetched_at_utc": None,
                    "last_error": entry.last_error_message,
                    "last_error_at_utc": entry.last_error_at_utc,
                }
            age = max(0.0, clock() - entry.monotonic)
            return {
                "populated": True,
                "stale": age >= ttl,
                "age_seconds": round(age, 1),
                "fetched_at_utc": entry.fetched_at_utc,
                "last_error": entry.last_error_message,
                "last_error_at_utc": entry.last_error_at_utc,
            }

    def get_summary_status(self) -> dict[str, Any]:
        """Return aggregate cache diagnostics across all tracked NORAD IDs."""
        with self._index_lock:
            ids = list(self._entries.keys())
        populated = 0
        stale = 0
        errored = 0
        for nid in ids:
            status = self.get_status(nid)
            if status["populated"]:
                populated += 1
                if status["stale"]:
                    stale += 1
            elif status["last_error"]:
                errored += 1
        return {
            "entries_tracked": len(ids),
            "populated": populated,
            "stale": stale,
            "errored": errored,
            "cache_duration_seconds": settings.cache_duration_seconds,
            "max_entries": self._max_entries,
        }

    def clear(self, norad_id: int | None = None) -> None:
        """Clear one NORAD entry or the entire cache (primarily for tests)."""
        if norad_id is None:
            with self._index_lock:
                self._entries.clear()
            with self._global_retry_lock:
                self._global_retry_monotonic = 0.0
                self._global_last_error = None
            return
        with self._global_retry_lock:
            self._global_retry_monotonic = 0.0
            self._global_last_error = None
        with self._index_lock:
            entry = self._entries.get(norad_id)
        if entry is None:
            return
        with entry.lock:
            entry.data = None
            entry.monotonic = 0.0
            entry.fetched_at_utc = None
            entry.next_retry_monotonic = 0.0
            entry.last_error_message = None
            entry.last_error_kind = None
            entry.last_error_at_utc = None


default_store = OrbitalDataStore(
    disk_cache_path=settings.gp_cache_path if settings.gp_disk_cache_enabled else None,
    min_upstream_interval=settings.upstream_min_interval_seconds,
)


def get_gp_record(norad_id: int) -> dict[str, Any]:
    """Fetch a validated GP record directly from CelesTrak."""
    return default_store.fetch_gp_record(norad_id)


def get_cached_gp_record(norad_id: int, *, force_refresh: bool = False) -> CachedOrbitalData:
    """Return cached GP orbital data with freshness metadata for a NORAD ID."""
    return default_store.get_cached_record(norad_id, force_refresh=force_refresh)
