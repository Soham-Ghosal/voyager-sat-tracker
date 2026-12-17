"""Centralized environment-based configuration for VOYAGER SAT TRACKER."""

from dataclasses import dataclass
import logging
import os

DEFAULT_CELESTRAK_URL = (
    "https://celestrak.org/NORAD/elements/gp.php?CATNR=25544&FORMAT=JSON"
)
DEFAULT_CORS_ORIGINS = (
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
)
DEFAULT_USER_AGENT = "VoyagerSatTracker/1.0 (ISS Orbital Tracker)"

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


def _parse_url(name: str, default: str) -> str:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    value = raw.strip()
    if not (value.startswith("https://") or value.startswith("http://")):
        _logger.warning("Invalid URL scheme for %s=%r; using default", name, raw)
        return default
    return value


@dataclass(frozen=True)
class Settings:
    """Runtime settings loaded from environment variables."""

    celestrak_url: str
    cache_duration_seconds: int
    stale_cache_max_age_seconds: int
    failure_retry_seconds: int
    request_connect_timeout: float
    request_read_timeout: float
    cors_origins: tuple[str, ...]
    log_level: str
    iers_auto_download: bool
    iers_remote_timeout: float
    user_agent: str


def load_settings() -> Settings:
    """Load and validate application settings from environment variables."""
    log_level = os.getenv("VOYAGER_LOG_LEVEL", "INFO").strip().upper() or "INFO"
    if log_level not in {"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"}:
        log_level = "INFO"

    return Settings(
        celestrak_url=_parse_url("VOYAGER_CELESTRAK_URL", DEFAULT_CELESTRAK_URL),
        cache_duration_seconds=_parse_int(
            "VOYAGER_CACHE_DURATION_SECONDS", 3600, minimum=1
        ),
        stale_cache_max_age_seconds=_parse_int(
            "VOYAGER_STALE_CACHE_MAX_AGE_SECONDS", 604800, minimum=0
        ),
        failure_retry_seconds=_parse_int(
            "VOYAGER_FAILURE_RETRY_SECONDS", 30, minimum=0
        ),
        request_connect_timeout=_parse_float(
            "VOYAGER_REQUEST_CONNECT_TIMEOUT", 5.0, minimum=0.5
        ),
        request_read_timeout=_parse_float(
            "VOYAGER_REQUEST_READ_TIMEOUT", 10.0, minimum=0.5
        ),
        cors_origins=_parse_origins("VOYAGER_CORS_ORIGINS", DEFAULT_CORS_ORIGINS),
        log_level=log_level,
        iers_auto_download=_parse_bool("VOYAGER_IERS_AUTO_DOWNLOAD", False),
        iers_remote_timeout=_parse_float(
            "VOYAGER_IERS_REMOTE_TIMEOUT", 5.0, minimum=0.5
        ),
        user_agent=os.getenv("VOYAGER_USER_AGENT", DEFAULT_USER_AGENT).strip()
        or DEFAULT_USER_AGENT,
    )


def configure_logging(level_name: str | None = None) -> None:
    """Configure root/voyager logging once without duplicating handlers."""
    target_level = getattr(logging, (level_name or settings.log_level).upper(), logging.INFO)
    logger = logging.getLogger("voyager")
    logger.setLevel(target_level)
    if not logger.handlers and not logging.getLogger().handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(
            logging.Formatter("%(asctime)s %(levelname)s [%(name)s] %(message)s")
        )
        logger.addHandler(handler)


settings = load_settings()
