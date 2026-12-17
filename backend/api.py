"""FastAPI HTTP API for VOYAGER SAT TRACKER (multi-satellite + legacy ISS endpoints)."""

from contextlib import asynccontextmanager
from datetime import date, datetime, timezone
import logging
import math
from pathlib import Path as FsPath
import sys
from typing import Any

from fastapi import FastAPI, HTTPException, Path, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
import numpy as np
from starlette.middleware.base import BaseHTTPMiddleware

if __package__ in (None, ""):
    _repo_root = str(FsPath(__file__).resolve().parent.parent)
    if _repo_root not in sys.path:
        sys.path.insert(0, _repo_root)

from backend.config import configure_logging, settings
from backend.iss_data import (
    InvalidOrbitalDataError,
    UpstreamUnavailableError,
    get_cache_status,
    get_cached_iss_record,
)
from backend.iss_location import get_iss_position, get_iss_position_with_status
from backend.orbital_data import (
    CachedOrbitalData,
    ISS_NORAD_ID,
    SatelliteDataNotFoundError,
    default_store,
    parse_gp_epoch_utc,
)
from backend.orbital_engine import (
    PREDICTED_POSITION_DISCLAIMER,
    PropagationError,
    assess_element_freshness,
    build_freshness_summary,
    calculate_satellite_position,
    compute_orbit_path,
    compute_orbital_parameters,
)
from backend.passes import predict_passes
from backend.rate_limit import RateLimitMiddleware, SlidingWindowRateLimiter
from backend.registry import (
    CATEGORY_METADATA,
    MAX_NORAD_ID,
    MIN_NORAD_ID,
    SatelliteCategory,
    SatelliteRecord,
    TrackingStatus,
    default_registry,
)
from backend.schemas import (
    BatchPositionError,
    BatchPositionsResponse,
    CategoriesResponse,
    HealthResponse,
    HomeResponse,
    IssMetadataResponse,
    IssOrbitalDataResponse,
    IssPositionResponse,
    OrbitPathResponse,
    PassPredictionResponse,
    SatelliteDetailResponse,
    SatelliteListResponse,
    SatelliteOrbitalDataResponse,
    SatellitePositionResponse,
    SatelliteTrailResponse,
)
from backend.trail_store import default_trail_store

configure_logging()
logger = logging.getLogger("voyager.api")

registry = default_registry
orbital_store = default_store
trail_store = default_trail_store
rate_limiter = SlidingWindowRateLimiter(
    enabled=settings.rate_limit_enabled,
    default_limit=settings.rate_limit_requests,
    expensive_limit=settings.rate_limit_expensive_requests,
    window_seconds=settings.rate_limit_window_seconds,
)


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    logger.info(
        "VOYAGER SAT TRACKER API starting (env=%s, catalog=%d satellites, allow_unregistered=%s, rate_limit=%s, trust_proxy=%s).",
        settings.environment,
        len(registry),
        settings.allow_unregistered_norad,
        settings.rate_limit_enabled,
        settings.trust_proxy_headers,
    )
    if settings.is_production:
        if not settings.cors_origins:
            logger.warning(
                "VOYAGER_CORS_ORIGINS is empty in production; cross-origin browser requests will be blocked."
            )
        elif "*" in settings.cors_origins:
            logger.warning(
                "VOYAGER_CORS_ORIGINS contains wildcard '*' in production; restrict to your frontend domain."
            )
    try:
        yield
    finally:
        trail_store.close()
        orbital_store.session.close()


class _SecurityHeadersMiddleware(BaseHTTPMiddleware):
    """Attach standard HTTP security headers (and HSTS over HTTPS) to all responses."""

    async def dispatch(self, request: Request, call_next):
        response = await call_next(request)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
        response.headers.setdefault(
            "Permissions-Policy", "camera=(), microphone=(), geolocation=()"
        )
        forwarded_proto = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
        if request.url.scheme == "https" or forwarded_proto == "https":
            response.headers.setdefault(
                "Strict-Transport-Security", "max-age=31536000; includeSubDomains"
            )
        return response


OPENAPI_TAGS = [
    {"name": "System", "description": "Service status, health diagnostics, and cache summaries."},
    {
        "name": "Satellites",
        "description": (
            "Multi-satellite catalog, SGP4/SDP4 calculated positions, orbital elements, "
            "predicted ground tracks, pass predictions, and stored calculated trails."
        ),
    },
    {
        "name": "Legacy ISS",
        "description": "Original ISS-specific endpoints preserved for backwards compatibility.",
    },
]

app = FastAPI(
    title="VOYAGER SAT TRACKER",
    description=(
        "Multi-satellite orbital tracking and prediction API powered by CelesTrak GP "
        "elements, SGP4/SDP4 propagation, and Astropy TEME-to-ITRS transformations. "
        "All returned positions and passes are model-propagated calculations (UTC, WGS-84), "
        "not direct measured satellite telemetry."
    ),
    version="2.0.0",
    openapi_tags=OPENAPI_TAGS,
    docs_url="/docs" if settings.enable_docs else None,
    redoc_url="/redoc" if settings.enable_docs else None,
    openapi_url="/openapi.json" if settings.enable_docs else None,
    lifespan=_lifespan,
)

# Register RateLimitMiddleware before CORSMiddleware so CORS runs outermost and
# attaches Access-Control-Allow-Origin even on HTTP 429 responses.
app.add_middleware(
    RateLimitMiddleware,
    limiter=rate_limiter,
    trust_proxy_headers=settings.trust_proxy_headers,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=list(settings.cors_origins),
    allow_credentials=False,
    allow_methods=["GET", "OPTIONS"],
    allow_headers=["Accept", "Content-Type"],
    expose_headers=[
        "X-Data-Stale",
        "X-Data-Age-Seconds",
        "X-Element-Status",
        "X-RateLimit-Limit",
        "X-RateLimit-Remaining",
        "X-RateLimit-Reset",
        "Retry-After",
    ],
)

app.add_middleware(_SecurityHeadersMiddleware)


# ==========================================
# HELPERS
# ==========================================


def make_json_safe(data: Any) -> Any:
    """Convert NumPy and temporal values into strictly JSON-compatible values."""
    if isinstance(data, dict):
        return {key: make_json_safe(value) for key, value in data.items()}
    if isinstance(data, (list, tuple)):
        return [make_json_safe(value) for value in data]
    if isinstance(data, np.ndarray):
        return make_json_safe(data.tolist())
    if isinstance(data, np.generic):
        return make_json_safe(data.item())
    if isinstance(data, float) and not math.isfinite(data):
        raise ValueError(f"Non-finite float value is not valid JSON: {data!r}")
    if isinstance(data, (datetime, date)):
        return data.isoformat()
    return data


def _apply_cache_headers(
    response: Response,
    *,
    is_stale: bool,
    age_seconds: float,
    element_status: str | None = None,
) -> None:
    response.headers["X-Data-Stale"] = "true" if is_stale else "false"
    response.headers["X-Data-Age-Seconds"] = f"{age_seconds:.1f}"
    if element_status:
        response.headers["X-Element-Status"] = element_status
    response.headers["Cache-Control"] = "no-store"


def _serialize_catalog_record(record: SatelliteRecord) -> dict[str, Any]:
    return {
        "name": record.name,
        "catalog_name": record.catalog_name,
        "short_name": record.short_name,
        "norad_id": record.norad_id,
        "cospar_id": record.cospar_id,
        "category": record.category.value,
        "category_label": CATEGORY_METADATA[record.category][0],
        "orbit_regime": record.orbit_regime,
        "operator": record.operator,
        "launch_date": record.launch_date,
        "mission_description": record.mission_description,
        "orbital_data_source": record.orbital_data_source,
        "celestrak_group": record.celestrak_group,
        "tracking_status": record.tracking_status.value,
        "recommended_update_interval_seconds": record.recommended_update_interval_seconds,
        "aliases": list(record.aliases),
        "registered": True,
    }


def _resolve_catalog_entry(norad_id: int) -> SatelliteRecord | None:
    entry = registry.get(norad_id)
    if entry is None and not settings.allow_unregistered_norad:
        raise HTTPException(
            status_code=404,
            detail=(
                f"Satellite with NORAD ID {norad_id} is not in the configured Voyager catalog. "
                "Query GET /satellites to list available satellites."
            ),
        )
    return entry


def _parse_optional_utc(raw: str | None, *, param_name: str) -> datetime | None:
    if raw is None or not raw.strip():
        return None
    try:
        return parse_gp_epoch_utc(raw)
    except InvalidOrbitalDataError as error:
        raise HTTPException(
            status_code=422,
            detail=f"Invalid ISO-8601 UTC timestamp for '{param_name}': {raw!r}.",
        ) from error


def _map_orbital_error(error: Exception, norad_id: int) -> HTTPException:
    if isinstance(error, SatelliteDataNotFoundError):
        return HTTPException(
            status_code=404,
            detail=f"No active GP orbital elements were found for NORAD ID {norad_id} on CelesTrak.",
        )
    if isinstance(error, UpstreamUnavailableError):
        logger.warning("Upstream unavailable for NORAD %d: %s", norad_id, error)
        return HTTPException(
            status_code=503,
            detail="Satellite orbital data is temporarily unavailable from CelesTrak. Please try again shortly.",
            headers={"Retry-After": str(settings.failure_retry_seconds)},
        )
    if isinstance(error, (InvalidOrbitalDataError, KeyError)):
        logger.error("Invalid upstream GP data for NORAD %d: %s", norad_id, error)
        return HTTPException(
            status_code=502,
            detail=f"Received invalid orbital elements for NORAD ID {norad_id} from the upstream provider.",
        )
    if isinstance(error, PropagationError):
        logger.warning("Propagation failed for NORAD %d: %s", norad_id, error)
        return HTTPException(
            status_code=422,
            detail=f"Unable to propagate orbit for NORAD ID {norad_id}: {error}",
        )
    if isinstance(error, ValueError):
        return HTTPException(status_code=422, detail=str(error))

    logger.exception("Unexpected error processing request for NORAD %d", norad_id)
    return HTTPException(
        status_code=500,
        detail=f"An unexpected server error occurred while processing NORAD ID {norad_id}.",
    )


def _fetch_gp_for_id(norad_id: int) -> CachedOrbitalData:
    if norad_id == ISS_NORAD_ID:
        return get_cached_iss_record()
    return orbital_store.get_cached_record(norad_id)


def _build_position_payload(
    record: CachedOrbitalData,
    catalog_entry: SatelliteRecord | None,
    *,
    target_time: datetime | None,
    record_trail: bool,
) -> dict[str, Any]:
    calculated_at = datetime.now(timezone.utc)
    pos = calculate_satellite_position(record.data, at_time=target_time or calculated_at)
    effective_time = datetime.fromisoformat(pos["time_utc"])
    freshness_obj = assess_element_freshness(record.data, at_time=effective_time)
    freshness, warnings = build_freshness_summary(record, freshness_obj)

    if record_trail and target_time is None:
        trail_store.record_position(
            norad_id=record.norad_id,
            calculated_at_utc=pos["time_utc"],
            latitude=pos["latitude"],
            longitude=pos["longitude"],
            altitude_km=pos["altitude_km"],
            speed_km_s=pos["speed_km_s"],
            propagation_model=pos["propagation_model"],
            element_epoch_utc=freshness["epoch_utc"],
            data_stale=bool(record.is_stale or freshness["element_status"] == "stale"),
        )

    interval = (
        catalog_entry.recommended_update_interval_seconds
        if catalog_entry is not None
        else settings.default_update_interval_seconds
    )

    return make_json_safe(
        {
            "norad_id": record.norad_id,
            "satellite": pos["satellite"],
            "display_name": catalog_entry.name if catalog_entry else None,
            "category": catalog_entry.category.value if catalog_entry else None,
            "classification": "predicted_orbital_position",
            "is_measured_telemetry": False,
            "propagation_model": pos["propagation_model"],
            "reference_frame": "ITRS / WGS-84 geodetic",
            "time_standard": "UTC",
            "time_utc": pos["time_utc"],
            "calculated_at_utc": calculated_at.isoformat(),
            "latitude": pos["latitude"],
            "longitude": pos["longitude"],
            "altitude_km": pos["altitude_km"],
            "speed_km_s": round(pos["speed_km_s"], 4),
            "velocity_teme_km_s": pos["velocity"],
            "recommended_update_interval_seconds": interval,
            "data_freshness": freshness,
            "warnings": warnings,
            "disclaimer": PREDICTED_POSITION_DISCLAIMER,
        }
    )


# ==========================================
# SYSTEM ENDPOINTS
# ==========================================


@app.get("/", response_model=HomeResponse, tags=["System"], summary="API overview")
def home() -> dict[str, str]:
    return {
        "project": "VOYAGER SAT TRACKER",
        "description": "ISS Satellite tracking",
        "status": "Online",
    }


@app.get("/health", response_model=HealthResponse, tags=["System"], summary="Health & cache status")
def health_check() -> dict[str, Any]:
    return {
        "status": "Healthy",
        "backend": "FastAPI",
        "server": "Uvicorn",
        "orbital_cache": get_cache_status(),
        "catalog_count": len(registry),
        "multi_satellite_cache": orbital_store.get_summary_status(),
        "recommended_update_interval_seconds": settings.default_update_interval_seconds,
        "trail_storage_enabled": trail_store.enabled,
        "rate_limit": {
            "enabled": rate_limiter.enabled,
            "standard_requests_per_window": rate_limiter.default_limit,
            "expensive_requests_per_window": rate_limiter.expensive_limit,
            "window_seconds": rate_limiter.window_seconds,
        },
    }


# ==========================================
# MULTI-SATELLITE ENDPOINTS
# ==========================================


@app.get(
    "/satellites",
    response_model=SatelliteListResponse,
    tags=["Satellites"],
    summary="List, search, and filter registered satellites",
)
def list_satellites(
    q: str | None = Query(
        default=None,
        max_length=100,
        description="Case-insensitive search across name, NORAD ID, COSPAR ID, operator, aliases, and description.",
    ),
    category: SatelliteCategory | None = Query(default=None, description="Filter by satellite category."),
    status: TrackingStatus | None = Query(default=None, description="Filter by tracking status."),
    orbit_regime: str | None = Query(
        default=None, max_length=16, description="Filter by orbit regime (e.g. LEO, MEO, GEO, GSO)."
    ),
    operator: str | None = Query(
        default=None, max_length=80, description="Case-insensitive substring filter on operator."
    ),
    limit: int = Query(default=50, ge=1, le=200, description="Maximum records to return."),
    offset: int = Query(default=0, ge=0, description="Number of matching records to skip."),
) -> dict[str, Any]:
    matched = registry.search(
        query=q,
        category=category,
        status=status,
        orbit_regime=orbit_regime,
        operator=operator,
    )
    page = matched[offset : offset + limit]
    return {
        "total": len(matched),
        "returned": len(page),
        "offset": offset,
        "limit": limit,
        "default_update_interval_seconds": settings.default_update_interval_seconds,
        "allow_unregistered_norad": settings.allow_unregistered_norad,
        "filters": {
            "q": q,
            "category": category.value if category else None,
            "status": status.value if status else None,
            "orbit_regime": orbit_regime.upper() if orbit_regime else None,
            "operator": operator,
        },
        "categories": registry.categories(),
        "satellites": [_serialize_catalog_record(item) for item in page],
    }


@app.get(
    "/satellites/categories",
    response_model=CategoriesResponse,
    tags=["Satellites"],
    summary="List satellite categories and counts",
)
def list_categories() -> dict[str, Any]:
    return {
        "categories": registry.categories(),
        "total_satellites": len(registry),
    }


@app.get(
    "/satellites/positions",
    response_model=BatchPositionsResponse,
    tags=["Satellites"],
    summary="Get calculated positions for multiple satellites concurrently",
)
def batch_satellite_positions(
    response: Response,
    ids: str | None = Query(
        default=None,
        description="Comma-separated NORAD IDs (e.g. '25544,20580,54234'). Omit to query all active registered satellites (or filter by category).",
    ),
    category: SatelliteCategory | None = Query(
        default=None, description="Optional category filter when 'ids' is omitted."
    ),
    at: str | None = Query(
        default=None, description="Optional ISO-8601 UTC timestamp for propagation (defaults to current UTC time)."
    ),
    record_trail: bool = Query(
        default=False, description="When true and 'at' is omitted, append calculated points to the SQLite trail store."
    ),
) -> dict[str, Any]:
    target_time = _parse_optional_utc(at, param_name="at")
    requested_ids: list[int] = []

    if ids is not None and ids.strip():
        for raw_token in ids.split(","):
            token = raw_token.strip()
            if not token:
                continue
            try:
                nid = int(token)
            except ValueError as error:
                raise HTTPException(
                    status_code=422, detail=f"Invalid NORAD ID in 'ids': {token!r}."
                ) from error
            if not (MIN_NORAD_ID <= nid <= MAX_NORAD_ID):
                raise HTTPException(
                    status_code=422,
                    detail=f"NORAD ID {nid} must be between {MIN_NORAD_ID} and {MAX_NORAD_ID}.",
                )
            if nid not in requested_ids:
                requested_ids.append(nid)
        if not requested_ids:
            raise HTTPException(status_code=422, detail="Parameter 'ids' did not contain any valid NORAD IDs.")
    else:
        entries = registry.search(category=category, status=TrackingStatus.ACTIVE)
        requested_ids = [item.norad_id for item in entries]

    if len(requested_ids) > settings.max_batch_satellites:
        raise HTTPException(
            status_code=422,
            detail=(
                f"Requested {len(requested_ids)} satellites, exceeding the maximum batch size of "
                f"{settings.max_batch_satellites}."
            ),
        )

    errors_by_id: dict[int, BatchPositionError] = {}
    fetch_ids: list[int] = []
    for nid in requested_ids:
        if not settings.allow_unregistered_norad and not registry.contains(nid):
            errors_by_id[nid] = BatchPositionError(
                norad_id=nid,
                status_code=404,
                detail=f"Satellite with NORAD ID {nid} is not in the configured Voyager catalog.",
            )
        else:
            fetch_ids.append(nid)

    records, fetch_errors = orbital_store.get_cached_records_batch(fetch_ids)
    for nid, err in fetch_errors.items():
        http_err = _map_orbital_error(err, nid)
        errors_by_id[nid] = BatchPositionError(
            norad_id=nid, status_code=http_err.status_code, detail=str(http_err.detail)
        )

    positions: list[dict[str, Any]] = []
    for nid in requested_ids:
        rec = records.get(nid)
        if rec is None:
            continue
        try:
            positions.append(
                _build_position_payload(
                    rec,
                    registry.get(nid),
                    target_time=target_time,
                    record_trail=record_trail,
                )
            )
        except Exception as err:
            http_err = _map_orbital_error(err, nid)
            errors_by_id[nid] = BatchPositionError(
                norad_id=nid, status_code=http_err.status_code, detail=str(http_err.detail)
            )

    errors_list = [errors_by_id[nid].model_dump() for nid in requested_ids if nid in errors_by_id]
    response.headers["Cache-Control"] = "no-store"

    return {
        "classification": "predicted_orbital_position",
        "is_measured_telemetry": False,
        "time_standard": "UTC",
        "calculated_at_utc": datetime.now(timezone.utc).isoformat(),
        "requested_count": len(requested_ids),
        "returned_count": len(positions),
        "error_count": len(errors_list),
        "positions": positions,
        "errors": errors_list,
        "disclaimer": PREDICTED_POSITION_DISCLAIMER,
    }


@app.get(
    "/satellites/{norad_id}",
    response_model=SatelliteDetailResponse,
    tags=["Satellites"],
    summary="Get metadata and cache status for one satellite",
)
def get_satellite_detail(
    norad_id: int = Path(..., ge=MIN_NORAD_ID, le=MAX_NORAD_ID, description="NORAD catalog ID (1–999999)."),
) -> dict[str, Any]:
    entry = _resolve_catalog_entry(norad_id)
    cache_status = (
        get_cache_status() if norad_id == ISS_NORAD_ID else orbital_store.get_status(norad_id)
    )
    endpoints = {
        "position": f"/satellites/{norad_id}/position",
        "orbital_data": f"/satellites/{norad_id}/orbital-data",
        "orbit": f"/satellites/{norad_id}/orbit",
        "passes": f"/satellites/{norad_id}/passes",
        "trail": f"/satellites/{norad_id}/trail",
    }

    if entry is not None:
        payload = _serialize_catalog_record(entry)
    else:
        payload = {
            "name": f"NORAD {norad_id}",
            "catalog_name": None,
            "short_name": str(norad_id),
            "norad_id": norad_id,
            "cospar_id": None,
            "category": "unregistered",
            "category_label": "Unregistered",
            "orbit_regime": "UNKNOWN",
            "operator": None,
            "launch_date": None,
            "mission_description": "Unregistered satellite queried directly via CelesTrak GP catalog ID.",
            "orbital_data_source": "CelesTrak GP (NORAD General Perturbations)",
            "celestrak_group": None,
            "tracking_status": "active",
            "recommended_update_interval_seconds": settings.default_update_interval_seconds,
            "aliases": [],
            "registered": False,
        }

    payload["cache_status"] = cache_status
    payload["endpoints"] = endpoints
    return payload


@app.get(
    "/satellites/{norad_id}/position",
    response_model=SatellitePositionResponse,
    tags=["Satellites"],
    summary="Calculate satellite geographic position via SGP4/SDP4",
)
def get_satellite_position(
    response: Response,
    norad_id: int = Path(..., ge=MIN_NORAD_ID, le=MAX_NORAD_ID, description="NORAD catalog ID (1–999999)."),
    at: str | None = Query(
        default=None, description="Optional ISO-8601 UTC timestamp for propagation (defaults to current UTC time)."
    ),
    record_trail: bool = Query(
        default=True, description="When true and 'at' is omitted, store the calculated position in the bounded trail store."
    ),
) -> dict[str, Any]:
    entry = _resolve_catalog_entry(norad_id)
    target_time = _parse_optional_utc(at, param_name="at")
    try:
        record = _fetch_gp_for_id(norad_id)
        payload = _build_position_payload(
            record, entry, target_time=target_time, record_trail=record_trail
        )
        _apply_cache_headers(
            response,
            is_stale=record.is_stale,
            age_seconds=record.age_seconds,
            element_status=payload["data_freshness"]["element_status"],
        )
        return payload
    except HTTPException:
        raise
    except Exception as error:
        raise _map_orbital_error(error, norad_id) from error


@app.get(
    "/satellites/{norad_id}/orbital-data",
    response_model=SatelliteOrbitalDataResponse,
    tags=["Satellites"],
    summary="Get GP orbital elements and derived orbital parameters",
)
def get_satellite_orbital_data(
    response: Response,
    norad_id: int = Path(..., ge=MIN_NORAD_ID, le=MAX_NORAD_ID, description="NORAD catalog ID (1–999999)."),
) -> dict[str, Any]:
    entry = _resolve_catalog_entry(norad_id)
    try:
        record = _fetch_gp_for_id(norad_id)
        data = record.data
        derived = compute_orbital_parameters(data)
        freshness_obj = assess_element_freshness(data)
        freshness, warnings = build_freshness_summary(record, freshness_obj)

        payload = make_json_safe(
            {
                "norad_id": record.norad_id,
                "satellite": data["OBJECT_NAME"],
                "display_name": entry.name if entry else None,
                "object_id": data["OBJECT_ID"],
                "classification": "mean_orbital_elements",
                "is_measured_telemetry": False,
                "time_standard": "UTC",
                "epoch": data["EPOCH"],
                "epoch_utc": freshness["epoch_utc"],
                "inclination": data["INCLINATION"],
                "eccentricity": data["ECCENTRICITY"],
                "mean_motion": data["MEAN_MOTION"],
                "raan": data["RA_OF_ASC_NODE"],
                "argument_of_pericenter": data["ARG_OF_PERICENTER"],
                "mean_anomaly": data["MEAN_ANOMALY"],
                "derived_parameters": derived,
                "data_freshness": freshness,
                "warnings": warnings,
            }
        )
        _apply_cache_headers(
            response,
            is_stale=record.is_stale,
            age_seconds=record.age_seconds,
            element_status=freshness["element_status"],
        )
        return payload
    except HTTPException:
        raise
    except Exception as error:
        raise _map_orbital_error(error, norad_id) from error


@app.get(
    "/satellites/{norad_id}/orbit",
    response_model=OrbitPathResponse,
    tags=["Satellites"],
    summary="Predict future orbital path and antimeridian-split ground track",
)
def get_satellite_orbit(
    response: Response,
    norad_id: int = Path(..., ge=MIN_NORAD_ID, le=MAX_NORAD_ID, description="NORAD catalog ID (1–999999)."),
    start_time: str | None = Query(
        default=None, description="Optional ISO-8601 UTC anchor time (defaults to current UTC time)."
    ),
    duration_minutes: float | None = Query(
        default=None,
        gt=0.0,
        description=f"Future prediction duration in minutes (defaults to one full orbital period; max {settings.max_orbit_duration_minutes}).",
    ),
    include_past_minutes: float = Query(
        default=0.0,
        ge=0.0,
        description="Optional past propagated minutes prior to start_time.",
    ),
    step_seconds: int | None = Query(
        default=None,
        ge=5,
        le=3600,
        description=f"Sampling step in seconds (defaults automatically to orbit regime; total points <= {settings.max_orbit_points}).",
    ),
) -> dict[str, Any]:
    entry = _resolve_catalog_entry(norad_id)
    anchor = _parse_optional_utc(start_time, param_name="start_time")
    try:
        record = _fetch_gp_for_id(norad_id)
        payload = compute_orbit_path(
            record,
            start_time=anchor,
            duration_minutes=duration_minutes,
            step_seconds=step_seconds,
            include_past_minutes=include_past_minutes,
        )
        payload["display_name"] = entry.name if entry else None
        _apply_cache_headers(
            response,
            is_stale=record.is_stale,
            age_seconds=record.age_seconds,
            element_status=payload["data_freshness"]["element_status"],
        )
        return make_json_safe(payload)
    except HTTPException:
        raise
    except Exception as error:
        raise _map_orbital_error(error, norad_id) from error


@app.get(
    "/satellites/{norad_id}/passes",
    response_model=PassPredictionResponse,
    tags=["Satellites"],
    summary="Predict geometric passes over a ground-station observer",
)
def get_satellite_passes(
    response: Response,
    norad_id: int = Path(..., ge=MIN_NORAD_ID, le=MAX_NORAD_ID, description="NORAD catalog ID (1–999999)."),
    lat: float = Query(..., ge=-90.0, le=90.0, description="Observer geodetic latitude in degrees (WGS-84)."),
    lon: float = Query(..., ge=-180.0, le=180.0, description="Observer geodetic longitude in degrees (WGS-84)."),
    elevation_m: float = Query(
        default=0.0, ge=-500.0, le=10000.0, description="Observer elevation above WGS-84 ellipsoid in meters."
    ),
    min_elevation_deg: float = Query(
        default=10.0, ge=0.0, le=89.0, description="Minimum geometric elevation mask in degrees."
    ),
    days: float = Query(
        default=2.0,
        ge=0.1,
        description=f"Prediction window length in days (max {settings.max_pass_days}).",
    ),
    max_passes: int = Query(default=10, ge=1, le=50, description="Maximum passes to return."),
    start_time: str | None = Query(
        default=None, description="Optional ISO-8601 UTC window start (defaults to current UTC time)."
    ),
) -> dict[str, Any]:
    entry = _resolve_catalog_entry(norad_id)
    window_start = _parse_optional_utc(start_time, param_name="start_time")
    try:
        record = _fetch_gp_for_id(norad_id)
        payload = predict_passes(
            record,
            latitude=lat,
            longitude=lon,
            elevation_m=elevation_m,
            min_elevation_deg=min_elevation_deg,
            days=days,
            max_passes=max_passes,
            start_time=window_start,
        )
        payload["display_name"] = entry.name if entry else None
        _apply_cache_headers(
            response,
            is_stale=record.is_stale,
            age_seconds=record.age_seconds,
            element_status=payload["data_freshness"]["element_status"],
        )
        return make_json_safe(payload)
    except HTTPException:
        raise
    except Exception as error:
        raise _map_orbital_error(error, norad_id) from error


@app.get(
    "/satellites/{norad_id}/trail",
    response_model=SatelliteTrailResponse,
    tags=["Satellites"],
    summary="Retrieve persisted recent calculated positions",
)
def get_satellite_trail(
    response: Response,
    norad_id: int = Path(..., ge=MIN_NORAD_ID, le=MAX_NORAD_ID, description="NORAD catalog ID (1–999999)."),
    limit: int = Query(default=120, ge=1, le=500, description="Maximum chronological points to return."),
    since_minutes: float | None = Query(
        default=None, gt=0.0, description="Optional filter returning points from the past N minutes."
    ),
) -> dict[str, Any]:
    entry = _resolve_catalog_entry(norad_id)
    points = trail_store.get_trail(norad_id, limit=limit, since_minutes=since_minutes)
    response.headers["Cache-Control"] = "no-store"
    return {
        "norad_id": norad_id,
        "display_name": entry.name if entry else None,
        "classification": "historical_calculated_position",
        "is_measured_telemetry": False,
        "time_standard": "UTC",
        "persistence_enabled": trail_store.enabled,
        "point_count": len(points),
        "points": points,
    }


# ==========================================
# LEGACY ISS ENDPOINTS (COMPATIBILITY PRESERVED)
# ==========================================


@app.get(
    "/satellite/iss",
    response_model=IssPositionResponse,
    tags=["Legacy ISS"],
    summary="Legacy ISS calculated position",
)
def iss_tracking(response: Response) -> dict[str, Any]:
    try:
        iss_data, record = get_iss_position_with_status()
        payload = make_json_safe(iss_data)
        payload["data_stale"] = record.is_stale
        payload["data_age_seconds"] = record.age_seconds
        payload["warning"] = record.warning
        freshness = assess_element_freshness(record.data)
        trail_store.record_position(
            norad_id=ISS_NORAD_ID,
            calculated_at_utc=payload["time_utc"],
            latitude=payload["latitude"],
            longitude=payload["longitude"],
            altitude_km=payload["altitude_km"],
            speed_km_s=math.hypot(*payload["velocity"]),
            propagation_model="SGP4",
            element_epoch_utc=freshness.epoch_utc,
            data_stale=bool(record.is_stale or freshness.status == "stale"),
        )
        _apply_cache_headers(
            response, is_stale=record.is_stale, age_seconds=record.age_seconds
        )
        return payload

    except UpstreamUnavailableError as error:
        logger.warning("ISS position request failed (upstream unavailable): %s", error)
        raise HTTPException(
            status_code=503,
            detail="ISS orbital data is temporarily unavailable from CelesTrak. Please try again shortly.",
            headers={"Retry-After": str(settings.failure_retry_seconds)},
        ) from error

    except InvalidOrbitalDataError as error:
        logger.error("ISS position request failed (invalid upstream data): %s", error)
        raise HTTPException(
            status_code=502,
            detail="Received invalid ISS orbital data from the upstream provider.",
        ) from error

    except PropagationError as error:
        logger.warning("ISS position propagation failed: %s", error)
        raise HTTPException(
            status_code=422,
            detail=f"Unable to calculate ISS position: {error}",
        ) from error

    except Exception as error:
        logger.exception("Unexpected error during ISS position calculation")
        raise HTTPException(
            status_code=500,
            detail="Unable to calculate ISS position due to an internal server error.",
        ) from error


@app.get(
    "/satellite/iss/metadata",
    response_model=IssMetadataResponse,
    tags=["Legacy ISS"],
    summary="Legacy ISS mission metadata",
)
def iss_metadata() -> dict[str, Any]:
    return {
        "name": "International Space Station",
        "short_name": "ISS",
        "norad_id": 25544,
        "cospar_id": "1998-067A",
        "orbit_type": "Low Earth Orbit (LEO)",
        "launch_date": "1998-11-20",
        "launch_vehicle": "Space Shuttle Endeavour (STS-88)",
        "launch_site": "Kennedy Space Center, Florida, USA",
        "operator": "NASA, Roscosmos",
        "tracking_source": "CelesTrak",
        "position_method": "SGP4 Orbital Propagation",
        "coordinate_system": "ITRS (Earth-Centered, Earth-Fixed)",
        "status": "Active",
    }


@app.get(
    "/satellite/iss/orbital-data",
    response_model=IssOrbitalDataResponse,
    tags=["Legacy ISS"],
    summary="Legacy ISS GP orbital elements",
)
def iss_orbital_data(response: Response) -> dict[str, Any]:
    try:
        record = get_cached_iss_record()
        data = record.data
        payload = make_json_safe(
            {
                "satellite": data["OBJECT_NAME"],
                "norad_id": data["NORAD_CAT_ID"],
                "object_id": data["OBJECT_ID"],
                "epoch": data["EPOCH"],
                "inclination": data["INCLINATION"],
                "eccentricity": data["ECCENTRICITY"],
                "mean_motion": data["MEAN_MOTION"],
                "raan": data["RA_OF_ASC_NODE"],
                "argument_of_pericenter": data["ARG_OF_PERICENTER"],
                "mean_anomaly": data["MEAN_ANOMALY"],
                "data_stale": record.is_stale,
                "data_age_seconds": record.age_seconds,
                "warning": record.warning,
            }
        )
        _apply_cache_headers(
            response, is_stale=record.is_stale, age_seconds=record.age_seconds
        )
        return payload

    except UpstreamUnavailableError as error:
        logger.warning("ISS orbital data request failed (upstream unavailable): %s", error)
        raise HTTPException(
            status_code=503,
            detail="ISS orbital data is temporarily unavailable from CelesTrak. Please try again shortly.",
            headers={"Retry-After": str(settings.failure_retry_seconds)},
        ) from error

    except (InvalidOrbitalDataError, KeyError) as error:
        logger.error("ISS orbital data request failed (invalid upstream data): %s", error)
        raise HTTPException(
            status_code=502,
            detail="Received invalid ISS orbital data from the upstream provider.",
        ) from error

    except Exception as error:
        logger.exception("Unexpected error retrieving ISS orbital data")
        raise HTTPException(
            status_code=500,
            detail="Unable to retrieve ISS orbital data due to an internal server error.",
        ) from error


__all__ = ["app", "get_iss_position", "make_json_safe", "orbital_store", "rate_limiter", "registry", "trail_store"]
