"""FastAPI HTTP API for VOYAGER SAT TRACKER."""

from datetime import date, datetime
import logging
import math
from pathlib import Path
import sys
from typing import Any

from fastapi import FastAPI, HTTPException, Response
from fastapi.middleware.cors import CORSMiddleware
import numpy as np
from pydantic import BaseModel, Field

if __package__ in (None, ""):
    _repo_root = str(Path(__file__).resolve().parent.parent)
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

configure_logging()
logger = logging.getLogger("voyager.api")


class HomeResponse(BaseModel):
    project: str
    description: str
    status: str


class CacheStatusResponse(BaseModel):
    populated: bool
    stale: bool
    age_seconds: float | None = None
    fetched_at_utc: str | None = None
    last_error: str | None = None
    last_error_at_utc: str | None = None


class HealthResponse(BaseModel):
    status: str
    backend: str
    server: str
    orbital_cache: CacheStatusResponse


class IssPositionResponse(BaseModel):
    satellite: str
    norad_id: int
    time_utc: str
    latitude: float = Field(..., ge=-90.0, le=90.0)
    longitude: float = Field(..., ge=-180.0, le=180.0)
    altitude_km: float
    velocity: list[float] = Field(..., min_length=3, max_length=3)
    data_stale: bool = False
    data_age_seconds: float | None = None
    warning: str | None = None


class IssMetadataResponse(BaseModel):
    name: str
    short_name: str
    norad_id: int
    cospar_id: str
    orbit_type: str
    launch_date: str
    launch_vehicle: str
    launch_site: str
    operator: str
    tracking_source: str
    position_method: str
    coordinate_system: str
    status: str


class IssOrbitalDataResponse(BaseModel):
    satellite: str
    norad_id: int
    object_id: str
    epoch: str
    inclination: float
    eccentricity: float
    mean_motion: float
    raan: float
    argument_of_pericenter: float
    mean_anomaly: float
    data_stale: bool = False
    data_age_seconds: float | None = None
    warning: str | None = None


app = FastAPI(
    title="VOYAGER SAT TRACKER",
    description="Satellite tracking and orbital data API",
    version="1.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=list(settings.cors_origins),
    allow_credentials=False,
    allow_methods=["GET", "OPTIONS"],
    allow_headers=["Accept", "Content-Type"],
    expose_headers=["X-Data-Stale", "X-Data-Age-Seconds", "Retry-After"],
)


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


def _apply_cache_headers(response: Response, *, is_stale: bool, age_seconds: float) -> None:
    response.headers["X-Data-Stale"] = "true" if is_stale else "false"
    response.headers["X-Data-Age-Seconds"] = f"{age_seconds:.1f}"
    response.headers["Cache-Control"] = "no-store"


@app.get("/", response_model=HomeResponse)
def home() -> dict[str, str]:
    return {
        "project": "VOYAGER SAT TRACKER",
        "description": "ISS Satellite tracking",
        "status": "Online",
    }


@app.get("/health", response_model=HealthResponse)
def health_check() -> dict[str, Any]:
    return {
        "status": "Healthy",
        "backend": "FastAPI",
        "server": "Uvicorn",
        "orbital_cache": get_cache_status(),
    }


@app.get("/satellite/iss", response_model=IssPositionResponse)
def iss_tracking(response: Response) -> dict[str, Any]:
    try:
        iss_data, record = get_iss_position_with_status()
        payload = make_json_safe(iss_data)
        payload["data_stale"] = record.is_stale
        payload["data_age_seconds"] = record.age_seconds
        payload["warning"] = record.warning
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

    except Exception as error:
        logger.exception("Unexpected error during ISS position calculation")
        raise HTTPException(
            status_code=500,
            detail="Unable to calculate ISS position due to an internal server error.",
        ) from error


@app.get("/satellite/iss/metadata", response_model=IssMetadataResponse)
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


@app.get("/satellite/iss/orbital-data", response_model=IssOrbitalDataResponse)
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


__all__ = ["app", "get_iss_position", "make_json_safe"]
