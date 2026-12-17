# VOYAGER SAT TRACKER — Backend API Documentation (v2.0)

Interactive OpenAPI documentation is served automatically at `/docs` (Swagger UI) and `/redoc`.

## Running the Backend

From the repository root:

```bash
uvicorn backend.api:app --host 127.0.0.1 --port 8000
```

## Scientific & Data Provenance Notes

- **Orbital elements:** Retrieved on demand from CelesTrak GP (NORAD General Perturbations, OMM JSON) and cached per NORAD ID (default 7200 s / 2 h TTL, matching CelesTrak's guidance) with atomic on-disk persistence (`data/gp_cache.json`, configurable via `VOYAGER_GP_CACHE_PATH`) so server restarts do not re-fetch fresh records. Upstream fetches are bounded (`VOYAGER_MAX_UPSTREAM_CONCURRENCY=2`), paced (`VOYAGER_UPSTREAM_MIN_INTERVAL_SECONDS=0.5`), and protected by per-ID and global outage cooldowns with stale-cache fallback.
- **Propagation model:** `sgp4` automatically selects **SGP4** for near-Earth satellites (period < 225 min) and **SDP4** for deep-space satellites (period >= 225 min, such as GPS, Galileo, GOES-18, and TDRS-13).
- **Coordinate frames:** SGP4/SDP4 positions in `TEME` are transformed to Earth-fixed `ITRS` using Astropy and converted to WGS-84 geodetic latitude, longitude, and altitude. Reported velocity vectors remain in `TEME` (`km/s`).
- **Predicted vs. measured data:** All positions, orbital paths, passes, and stored trails are **propagated model calculations** (`is_measured_telemetry: false`), never direct measured telemetry.
- **Time standard:** All timestamps and epochs are normalized to **UTC** (ISO-8601).
- **Freshness:** Responses distinguish **cache staleness** (`cache_stale` / `X-Data-Stale`) from **element epoch age** (`element_status`: `fresh`, `aging`, `stale`), using separate thresholds for near-Earth (LEO) and deep-space (MEO/GEO) orbits.

## Endpoints

### System

| Method | Path | Description |
|---|---|---|
| `GET` | `/` | Service name, description, and status (preserved legacy contract). |
| `GET` | `/health` | Health status, ISS & multi-satellite cache summaries, catalog size, polling interval, trail status, and rate-limit settings. Makes no upstream requests. |

### Multi-Satellite

| Method | Path | Query Parameters | Description |
|---|---|---|---|
| `GET` | `/satellites` | `q`, `category`, `status`, `orbit_regime`, `operator`, `limit` (1–200), `offset` | List, search, and filter registered satellites. |
| `GET` | `/satellites/categories` | — | List all 6 categories with descriptions and counts. |
| `GET` | `/satellites/positions` | `ids` (CSV), `category`, `at` (UTC ISO), `record_trail` (`false`) | Concurrent batch positions (up to `VOYAGER_MAX_BATCH_SATELLITES`). Returns per-satellite `positions` and `errors` without failing the whole batch on one error. |
| `GET` | `/satellites/{norad_id}` | — | Satellite metadata, per-ID cache status, and endpoint links. |
| `GET` | `/satellites/{norad_id}/position` | `at` (UTC ISO), `record_trail` (`true`) | Calculated geographic position, TEME velocity/speed, freshness, and disclaimer. |
| `GET` | `/satellites/{norad_id}/orbital-data` | — | Validated GP elements plus derived Keplerian parameters (period, semi-major axis, apogee/perigee altitude, mean speed, inferred regime, BSTAR, drag rate). |
| `GET` | `/satellites/{norad_id}/orbit` | `start_time`, `duration_minutes`, `include_past_minutes`, `step_seconds` | Predicted orbital path and antimeridian-split `[lon, lat]` ground-track segments. Defaults to one orbital period. |
| `GET` | `/satellites/{norad_id}/passes` | `lat`*, `lon`*, `elevation_m` (0), `min_elevation_deg` (10), `days` (2), `max_passes` (10), `start_time` | Geometric RF/line-of-sight pass predictions (AOS/TCA/LOS refined to <= 0.5 s) with explicit `assumptions` and `visibility_summary` (`passes_found`, `continuously_visible`, `not_visible_in_window`). |
| `GET` | `/satellites/{norad_id}/trail` | `limit` (1–500), `since_minutes` | Chronological persisted calculated positions from SQLite (`historical_calculated_position`). |

\* Required query parameter.

### Legacy ISS (Preserved)

| Method | Path | Description |
|---|---|---|
| `GET` | `/satellite/iss` | Legacy ISS calculated position (shares cache with `/satellites/25544/*`). |
| `GET` | `/satellite/iss/metadata` | Legacy ISS static metadata. |
| `GET` | `/satellite/iss/orbital-data` | Legacy ISS cached GP elements. |

## Pass Prediction Assumptions

Every `/satellites/{norad_id}/passes` response embeds an `assumptions` object documenting:
- Time standard: UTC (ISO-8601).
- Propagation model: `SGP4` or `SDP4`.
- Frame: `TEME` → `ITRS` (WGS-84 ellipsoid).
- Elevation: Geometric topocentric elevation (`pressure = 0 hPa`; atmospheric refraction not applied).
- Horizon: Idealized unobstructed mathematical horizon at `elevation_m` (terrain/buildings excluded).
- Optical visibility & maneuvers: Not modeled (geometric RF line-of-sight only; no solar illumination, twilight, weather, or unmodeled station-keeping maneuvers).
- Search step & refinement: Adaptive coarse step (20 s for LEO < 120 min, 45 s for 120–225 min, 300 s for MEO, 600 s for GEO/GSO) refined via bisection and golden-section search to <= 0.5 s.

## Rate Limiting & Response Headers

- Sliding-window per-IP rate limiting is enabled by default (`120` req/60 s standard; `30` req/60 s for `/positions`, `/orbit`, and `/passes`). Exceeding the limit returns `HTTP 429` with `Retry-After`.
- Headers exposed for CORS: `X-Data-Stale`, `X-Data-Age-Seconds`, `X-Element-Status`, `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After`.

## Error Codes

- `404`: NORAD ID is not in the configured catalog (when `VOYAGER_ALLOW_UNREGISTERED_NORAD=false`) or CelesTrak has no GP data for it.
- `422`: Invalid NORAD ID, query parameter, timestamp, excessive orbit/batch request size, or SGP4/SDP4 propagation error.
- `429`: Rate limit exceeded.
- `502`: Upstream CelesTrak returned malformed/incomplete/mismatched GP data.
- `503`: CelesTrak is temporarily unreachable and no usable cached record exists (includes `Retry-After`).
- `500`: Unexpected internal server error (details logged server-side only).
