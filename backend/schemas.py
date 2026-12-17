"""Pydantic v2 response schemas for VOYAGER SAT TRACKER API."""

from typing import Any, Literal

from pydantic import BaseModel, Field


# ==========================================
# SHARED & SYSTEM SCHEMAS
# ==========================================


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


class MultiSatelliteCacheSummary(BaseModel):
    entries_tracked: int
    populated: int
    stale: int
    errored: int
    cache_duration_seconds: int
    max_entries: int


class RateLimitConfigSummary(BaseModel):
    enabled: bool
    standard_requests_per_window: int
    expensive_requests_per_window: int
    window_seconds: int


class HealthResponse(BaseModel):
    status: str
    backend: str
    server: str
    orbital_cache: CacheStatusResponse
    catalog_count: int
    multi_satellite_cache: MultiSatelliteCacheSummary
    recommended_update_interval_seconds: int
    trail_storage_enabled: bool
    rate_limit: RateLimitConfigSummary


class DataFreshnessResponse(BaseModel):
    source: str = Field(..., description="Upstream orbital element provider.")
    cache_fetched_at_utc: str = Field(..., description="UTC timestamp when GP elements were fetched.")
    cache_age_seconds: float = Field(..., ge=0.0, description="Seconds since the cached record was fetched.")
    cache_stale: bool = Field(..., description="True when serving expired cached elements during an upstream outage.")
    epoch_utc: str = Field(..., description="UTC epoch timestamp of the NORAD GP orbital element set.")
    epoch_age_hours: float = Field(..., description="Hours elapsed from element epoch to the calculation time.")
    element_status: Literal["fresh", "aging", "stale"] = Field(
        ..., description="Regime-aware freshness rating of the GP orbital element epoch."
    )


# ==========================================
# LEGACY ISS SCHEMAS (COMPATIBILITY PRESERVED)
# ==========================================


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


# ==========================================
# MULTI-SATELLITE CATALOG SCHEMAS
# ==========================================


class CategorySummary(BaseModel):
    id: str
    label: str
    description: str
    count: int = Field(..., ge=0)


class CategoriesResponse(BaseModel):
    categories: list[CategorySummary]
    total_satellites: int = Field(..., ge=0)


class SatelliteSummary(BaseModel):
    name: str
    catalog_name: str | None = None
    short_name: str
    norad_id: int
    cospar_id: str | None = None
    category: str
    category_label: str
    orbit_regime: str
    operator: str | None = None
    launch_date: str | None = None
    mission_description: str
    orbital_data_source: str
    celestrak_group: str | None = None
    tracking_status: str
    recommended_update_interval_seconds: int
    aliases: list[str] = Field(default_factory=list)
    registered: bool = True


class SatelliteListResponse(BaseModel):
    total: int = Field(..., ge=0)
    returned: int = Field(..., ge=0)
    offset: int = Field(..., ge=0)
    limit: int = Field(..., ge=1)
    default_update_interval_seconds: int
    allow_unregistered_norad: bool
    filters: dict[str, Any]
    categories: list[CategorySummary]
    satellites: list[SatelliteSummary]


class SatelliteDetailResponse(SatelliteSummary):
    cache_status: CacheStatusResponse
    endpoints: dict[str, str]


# ==========================================
# POSITION, ORBITAL DATA, ORBIT & PASSES
# ==========================================


class SatellitePositionResponse(BaseModel):
    norad_id: int
    satellite: str = Field(..., description="Catalog OBJECT_NAME from CelesTrak GP record.")
    display_name: str | None = Field(default=None, description="Registry display name, if registered.")
    category: str | None = None
    classification: Literal["predicted_orbital_position"] = "predicted_orbital_position"
    is_measured_telemetry: Literal[False] = False
    propagation_model: Literal["SGP4", "SDP4"]
    reference_frame: str = "ITRS / WGS-84 geodetic"
    time_standard: Literal["UTC"] = "UTC"
    time_utc: str = Field(..., description="UTC timestamp for which the position was propagated.")
    calculated_at_utc: str = Field(..., description="UTC timestamp when this calculation ran.")
    latitude: float = Field(..., ge=-90.0, le=90.0, description="Geodetic latitude in degrees (WGS-84).")
    longitude: float = Field(..., ge=-180.0, le=180.0, description="Geodetic longitude in degrees (WGS-84).")
    altitude_km: float = Field(..., description="Geodetic altitude above WGS-84 ellipsoid in km.")
    speed_km_s: float = Field(..., ge=0.0, description="Instantaneous inertial speed magnitude in TEME frame (km/s).")
    velocity_teme_km_s: list[float] = Field(
        ..., min_length=3, max_length=3, description="Velocity vector [vx, vy, vz] in TEME frame (km/s)."
    )
    recommended_update_interval_seconds: int
    data_freshness: DataFreshnessResponse
    warnings: list[str] = Field(default_factory=list)
    disclaimer: str


class BatchPositionError(BaseModel):
    norad_id: int
    status_code: int
    detail: str


class BatchPositionsResponse(BaseModel):
    classification: Literal["predicted_orbital_position"] = "predicted_orbital_position"
    is_measured_telemetry: Literal[False] = False
    time_standard: Literal["UTC"] = "UTC"
    calculated_at_utc: str
    requested_count: int = Field(..., ge=0)
    returned_count: int = Field(..., ge=0)
    error_count: int = Field(..., ge=0)
    positions: list[SatellitePositionResponse]
    errors: list[BatchPositionError]
    disclaimer: str


class DerivedOrbitalParameters(BaseModel):
    orbital_period_minutes: float
    orbital_period_seconds: float
    revolutions_per_day: float
    semi_major_axis_km: float
    apogee_altitude_km: float
    perigee_altitude_km: float
    mean_altitude_km: float
    mean_speed_km_s: float
    orbit_regime_inferred: str
    propagation_regime: Literal["near_earth", "deep_space"]
    propagation_model: Literal["SGP4", "SDP4"]
    bstar_drag_term: float | None = None
    mean_motion_dot: float | None = None
    rev_at_epoch: int | None = None
    element_set_no: int | None = None
    assumptions: str


class SatelliteOrbitalDataResponse(BaseModel):
    norad_id: int
    satellite: str
    display_name: str | None = None
    object_id: str
    classification: Literal["mean_orbital_elements"] = "mean_orbital_elements"
    is_measured_telemetry: Literal[False] = False
    time_standard: Literal["UTC"] = "UTC"
    epoch: str = Field(..., description="Raw GP epoch string from CelesTrak (UTC).")
    epoch_utc: str = Field(..., description="Normalized ISO-8601 UTC epoch timestamp.")
    inclination: float = Field(..., description="Inclination in degrees.")
    eccentricity: float = Field(..., description="Orbital eccentricity (dimensionless, [0, 1)).")
    mean_motion: float = Field(..., description="Mean motion in revolutions per day.")
    raan: float = Field(..., description="Right ascension of ascending node in degrees.")
    argument_of_pericenter: float = Field(..., description="Argument of pericenter in degrees.")
    mean_anomaly: float = Field(..., description="Mean anomaly in degrees.")
    derived_parameters: DerivedOrbitalParameters
    data_freshness: DataFreshnessResponse
    warnings: list[str] = Field(default_factory=list)


class OrbitPoint(BaseModel):
    time_utc: str
    offset_seconds: float
    latitude: float = Field(..., ge=-90.0, le=90.0)
    longitude: float = Field(..., ge=-180.0, le=180.0)
    altitude_km: float
    speed_km_s: float
    segment_index: int = Field(..., ge=0)
    is_future: bool


class OrbitPathResponse(BaseModel):
    norad_id: int
    satellite: str
    display_name: str | None = None
    classification: Literal["predicted_orbital_path"] = "predicted_orbital_path"
    is_measured_telemetry: Literal[False] = False
    propagation_model: Literal["SGP4", "SDP4"]
    reference_frame: str
    time_standard: Literal["UTC"] = "UTC"
    anchor_time_utc: str
    start_time_utc: str
    end_time_utc: str
    duration_minutes: float
    step_seconds: int
    orbital_period_minutes: float
    point_count: int = Field(..., ge=0)
    segment_count: int = Field(..., ge=0)
    truncated: bool = False
    points: list[OrbitPoint]
    ground_track_segments: list[list[list[float]]] = Field(
        ..., description="Antimeridian-split ground track segments of [longitude, latitude] pairs."
    )
    data_freshness: DataFreshnessResponse
    warnings: list[str] = Field(default_factory=list)
    disclaimer: str


class ObserverLocation(BaseModel):
    latitude: float = Field(..., ge=-90.0, le=90.0)
    longitude: float = Field(..., ge=-180.0, le=180.0)
    elevation_m: float


class PassEvent(BaseModel):
    time_utc: str
    azimuth_deg: float = Field(..., ge=0.0, le=360.0)
    elevation_deg: float = Field(..., ge=-90.0, le=90.0)
    range_km: float = Field(..., ge=0.0)


class SatellitePass(BaseModel):
    pass_number: int = Field(..., ge=1)
    aos: PassEvent = Field(..., description="Acquisition of signal (or window start if in progress).")
    tca: PassEvent = Field(..., description="Time of closest approach / maximum elevation.")
    los: PassEvent = Field(..., description="Loss of signal (or window end if in progress).")
    duration_seconds: float = Field(..., ge=0.0)
    max_elevation_deg: float
    in_progress_at_start: bool
    in_progress_at_end: bool


class PassAssumptions(BaseModel):
    time_standard: str
    propagation_model: Literal["SGP4", "SDP4"]
    reference_frame: str
    elevation_type: str
    horizon_model: str
    optical_visibility_modeled: bool
    optical_visibility_note: str
    maneuvers_modeled: bool
    maneuvers_note: str
    coarse_step_seconds: float
    refinement_precision_seconds: float
    detection_note: str
    iers_mode: str


class PassPredictionResponse(BaseModel):
    norad_id: int
    satellite: str
    display_name: str | None = None
    classification: Literal["predicted_pass_schedule"] = "predicted_pass_schedule"
    is_measured_telemetry: Literal[False] = False
    time_standard: Literal["UTC"] = "UTC"
    observer: ObserverLocation
    window_start_utc: str
    window_end_utc: str
    days: float
    min_elevation_deg: float
    visibility_summary: Literal["passes_found", "continuously_visible", "not_visible_in_window"]
    total_passes_found: int = Field(..., ge=0)
    returned_passes: int = Field(..., ge=0)
    truncated: bool = False
    passes: list[SatellitePass]
    assumptions: PassAssumptions
    data_freshness: DataFreshnessResponse
    warnings: list[str] = Field(default_factory=list)


class TrailPoint(BaseModel):
    time_utc: str
    latitude: float = Field(..., ge=-90.0, le=90.0)
    longitude: float = Field(..., ge=-180.0, le=180.0)
    altitude_km: float
    speed_km_s: float | None = None
    propagation_model: str
    element_epoch_utc: str
    data_stale: bool


class SatelliteTrailResponse(BaseModel):
    norad_id: int
    display_name: str | None = None
    classification: Literal["historical_calculated_position"] = "historical_calculated_position"
    is_measured_telemetry: Literal[False] = False
    time_standard: Literal["UTC"] = "UTC"
    persistence_enabled: bool
    point_count: int = Field(..., ge=0)
    points: list[TrailPoint]
