"""Centralized environment-based configuration for VOYAGER SAT TRACKER."""

from dataclasses import dataclass
import logging
import math
import os
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = BACKEND_DIR.parent

DEFAULT_CELESTRAK_URL = (
    "https://celestrak.org/NORAD/elements/gp.php?CATNR=25544&FORMAT=JSON"
)
DEFAULT_CELESTRAK_GP_URL_TEMPLATE = (
    "https://celestrak.org/NORAD/elements/gp.php?CATNR={norad_id}&FORMAT=JSON"
)
DEFAULT_CATALOG_PATH = str(BACKEND_DIR / "catalog.json")
DEFAULT_GP_CACHE_PATH = str(PROJECT_ROOT / "data" / "gp_cache.json")
DEFAULT_TRAIL_DB_PATH = str(PROJECT_ROOT / "data" / "voyager_trails.sqlite3")
DEFAULT_CORS_ORIGINS = (
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
)
DEFAULT_USER_AGENT = "VoyagerSatTracker/2.0 (Multi-Satellite Orbital Tracker)"

_logger = logging.getLogger("voyager.config")


def _parse_int(name: str, default: int, *, minimum: int = 0) -> int:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = int(raw.strip())
    except ValueError:
        _logger.warning("Invalid integer for %s=%r; using default %d", name, raw, default)
        return default
    if value < minimum:
        _logger.warning(
            "Value for %s=%d is below minimum %d; using minimum", name, value, minimum
        )
        return minimum
    return value


def _parse_float(name: str, default: float, *, minimum: float = 0.0) -> float:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = float(raw.strip())
    except ValueError:
        _logger.warning("Invalid float for %s=%r; using default %s", name, raw, default)
        return default
    if not math.isfinite(value):
        _logger.warning("Non-finite float for %s=%r; using default %s", name, raw, default)
        return default
    if value < minimum:
        _logger.warning(
            "Value for %s=%s is below minimum %s; using minimum", name, value, minimum
        )
        return minimum
    return value


def _parse_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    normalized = raw.strip().lower()
    if normalized in {"1", "true", "yes", "on"}:
        return True
    if normalized in {"0", "false", "no", "off"}:
        return False
    _logger.warning("Invalid boolean for %s=%r; using default %s", name, raw, default)
    return default


def _parse_origins(name: str, default: tuple[str, ...]) -> tuple[str, ...]:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    origins = tuple(origin.strip().rstrip("/") for origin in raw.split(",") if origin.strip())
    return origins or default


def _parse_url(name: str, default: str, *, required_token: str | None = None) -> str:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    value = raw.strip()
    if not (value.startswith("https://") or value.startswith("http://")):
        _logger.warning("Invalid URL scheme for %s=%r; using default", name, raw)
        return default
    if required_token and required_token not in value:
        _logger.warning(
            "URL template %s=%r missing required placeholder %s; using default",
            name,
            raw,
            required_token,
        )
        return default
    return value


@dataclass(frozen=True)
class Settings:
    """Runtime settings loaded from environment variables."""

    environment: str
    enable_docs: bool

    # Upstream CelesTrak endpoints & timeouts
    celestrak_url: str
    celestrak_gp_url_template: str
    cache_duration_seconds: int
    stale_cache_max_age_seconds: int
    failure_retry_seconds: int
    cache_max_entries: int
    max_upstream_concurrency: int
    upstream_min_interval_seconds: float
    gp_disk_cache_enabled: bool
    gp_cache_path: str
    request_connect_timeout: float
    request_read_timeout: float
    user_agent: str

    # Catalog & satellite access
    satellite_catalog_path: str
    allow_unregistered_norad: bool

    # Orbital element epoch freshness thresholds (hours)
    leo_epoch_warn_hours: float
    leo_epoch_stale_hours: float
    deep_space_epoch_warn_hours: float
    deep_space_epoch_stale_hours: float

    # Computation limits & client polling guidance
    default_update_interval_seconds: int
    max_batch_satellites: int
    max_orbit_points: int
    max_orbit_duration_minutes: int
    max_pass_days: float

    # Historical calculated-position trail storage (SQLite)
    trail_storage_enabled: bool
    trail_db_path: str
    trail_max_points_per_satellite: int
    trail_min_sample_interval_seconds: float
    trail_retention_hours: float

    # API rate limiting
    rate_limit_enabled: bool
    rate_limit_requests: int
    rate_limit_expensive_requests: int
    rate_limit_window_seconds: int
    trust_proxy_headers: bool

    # CORS, logging & Astropy IERS
    cors_origins: tuple[str, ...]
    log_level: str
    log_format: str
    iers_auto_download: bool
    iers_remote_timeout: float

    @property
    def is_production(self) -> bool:
        return self.environment == "production"


def load_settings() -> Settings:
    """Load and validate application settings from environment variables."""
    env_raw = os.getenv("VOYAGER_ENV", "development").strip().lower()
    environment = "production" if env_raw in {"prod", "production"} else "development"
    is_prod = environment == "production"

    log_level = os.getenv("VOYAGER_LOG_LEVEL", "INFO").strip().upper() or "INFO"
    if log_level not in {"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"}:
        log_level = "INFO"

    log_format_raw = os.getenv("VOYAGER_LOG_FORMAT", "text").strip().lower()
    log_format = "json" if log_format_raw == "json" else "text"

    catalog_path = os.getenv("VOYAGER_SATELLITE_CATALOG_PATH", "").strip() or DEFAULT_CATALOG_PATH
    gp_cache_path = os.getenv("VOYAGER_GP_CACHE_PATH", "").strip() or DEFAULT_GP_CACHE_PATH
    trail_db_path = os.getenv("VOYAGER_TRAIL_DB_PATH", "").strip() or DEFAULT_TRAIL_DB_PATH

    default_cors = () if is_prod else DEFAULT_CORS_ORIGINS

    return Settings(
        environment=environment,
        enable_docs=_parse_bool("VOYAGER_ENABLE_DOCS", True),
        celestrak_url=_parse_url("VOYAGER_CELESTRAK_URL", DEFAULT_CELESTRAK_URL),
        celestrak_gp_url_template=_parse_url(
            "VOYAGER_CELESTRAK_GP_URL_TEMPLATE",
            DEFAULT_CELESTRAK_GP_URL_TEMPLATE,
            required_token="{norad_id}",
        ),
        cache_duration_seconds=_parse_int(
            "VOYAGER_CACHE_DURATION_SECONDS", 7200, minimum=1
        ),
        stale_cache_max_age_seconds=_parse_int(
            "VOYAGER_STALE_CACHE_MAX_AGE_SECONDS", 604800, minimum=0
        ),
        failure_retry_seconds=_parse_int(
            "VOYAGER_FAILURE_RETRY_SECONDS", 30, minimum=0
        ),
        cache_max_entries=_parse_int("VOYAGER_CACHE_MAX_ENTRIES", 256, minimum=16),
        max_upstream_concurrency=_parse_int(
            "VOYAGER_MAX_UPSTREAM_CONCURRENCY", 2, minimum=1
        ),
        upstream_min_interval_seconds=_parse_float(
            "VOYAGER_UPSTREAM_MIN_INTERVAL_SECONDS", 0.5, minimum=0.0
        ),
        gp_disk_cache_enabled=_parse_bool("VOYAGER_GP_DISK_CACHE_ENABLED", True),
        gp_cache_path=gp_cache_path,
        request_connect_timeout=_parse_float(
            "VOYAGER_REQUEST_CONNECT_TIMEOUT", 8.0, minimum=0.5
        ),
        request_read_timeout=_parse_float(
            "VOYAGER_REQUEST_READ_TIMEOUT", 15.0, minimum=0.5
        ),
        user_agent=os.getenv("VOYAGER_USER_AGENT", DEFAULT_USER_AGENT).strip()
        or DEFAULT_USER_AGENT,
        satellite_catalog_path=catalog_path,
        allow_unregistered_norad=_parse_bool("VOYAGER_ALLOW_UNREGISTERED_NORAD", False),
        leo_epoch_warn_hours=_parse_float("VOYAGER_LEO_EPOCH_WARN_HOURS", 48.0, minimum=1.0),
        leo_epoch_stale_hours=_parse_float("VOYAGER_LEO_EPOCH_STALE_HOURS", 168.0, minimum=1.0),
        deep_space_epoch_warn_hours=_parse_float(
            "VOYAGER_DEEP_SPACE_EPOCH_WARN_HOURS", 168.0, minimum=1.0
        ),
        deep_space_epoch_stale_hours=_parse_float(
            "VOYAGER_DEEP_SPACE_EPOCH_STALE_HOURS", 336.0, minimum=1.0
        ),
        default_update_interval_seconds=_parse_int(
            "VOYAGER_DEFAULT_UPDATE_INTERVAL_SECONDS", 5, minimum=1
        ),
        max_batch_satellites=_parse_int("VOYAGER_MAX_BATCH_SATELLITES", 25, minimum=1),
        max_orbit_points=_parse_int("VOYAGER_MAX_ORBIT_POINTS", 720, minimum=10),
        max_orbit_duration_minutes=_parse_int(
            "VOYAGER_MAX_ORBIT_DURATION_MINUTES", 2880, minimum=5
        ),
        max_pass_days=_parse_float("VOYAGER_MAX_PASS_DAYS", 7.0, minimum=0.1),
        trail_storage_enabled=_parse_bool("VOYAGER_TRAIL_STORAGE_ENABLED", True),
        trail_db_path=trail_db_path,
        trail_max_points_per_satellite=_parse_int(
            "VOYAGER_TRAIL_MAX_POINTS_PER_SATELLITE", 500, minimum=10
        ),
        trail_min_sample_interval_seconds=_parse_float(
            "VOYAGER_TRAIL_MIN_SAMPLE_INTERVAL_SECONDS", 5.0, minimum=0.0
        ),
        trail_retention_hours=_parse_float("VOYAGER_TRAIL_RETENTION_HOURS", 24.0, minimum=0.5),
        rate_limit_enabled=_parse_bool("VOYAGER_RATE_LIMIT_ENABLED", True),
        rate_limit_requests=_parse_int("VOYAGER_RATE_LIMIT_REQUESTS", 120, minimum=1),
        rate_limit_expensive_requests=_parse_int(
            "VOYAGER_RATE_LIMIT_EXPENSIVE_REQUESTS", 30, minimum=1
        ),
        rate_limit_window_seconds=_parse_int(
            "VOYAGER_RATE_LIMIT_WINDOW_SECONDS", 60, minimum=1
        ),
        trust_proxy_headers=_parse_bool("VOYAGER_TRUST_PROXY_HEADERS", is_prod),
        cors_origins=_parse_origins("VOYAGER_CORS_ORIGINS", default_cors),
        log_level=log_level,
        log_format=log_format,
        iers_auto_download=_parse_bool("VOYAGER_IERS_AUTO_DOWNLOAD", False),
        iers_remote_timeout=_parse_float(
            "VOYAGER_IERS_REMOTE_TIMEOUT", 5.0, minimum=0.5
        ),
    )


class _JsonLogFormatter(logging.Formatter):
    """Minimal single-line JSON log formatter for cloud log collectors."""

    def format(self, record: logging.LogRecord) -> str:
        import json as _json
        from datetime import datetime as _dt, timezone as _tz

        payload = {
            "ts": _dt.fromtimestamp(record.created, tz=_tz.utc).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
        }
        if record.exc_info:
            payload["exception"] = self.formatException(record.exc_info)
        return _json.dumps(payload, separators=(",", ":"))


def configure_logging(level_name: str | None = None, log_format: str | None = None) -> None:
    """Configure voyager logging once without duplicating handlers."""
    target_level = getattr(logging, (level_name or settings.log_level).upper(), logging.INFO)
    fmt = (log_format or settings.log_format).lower()
    logger = logging.getLogger("voyager")
    logger.setLevel(target_level)
    if not logger.handlers and not logging.getLogger().handlers:
        handler = logging.StreamHandler()
        if fmt == "json":
            handler.setFormatter(_JsonLogFormatter())
        else:
            handler.setFormatter(
                logging.Formatter("%(asctime)s %(levelname)s [%(name)s] %(message)s")
            )
        logger.addHandler(handler)


settings = load_settings()
