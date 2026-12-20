# VOYAGER SAT TRACKER

**Interactive 3D multi-satellite orbital observation and mission-control web application.**

[![Live App](https://img.shields.io/badge/Live%20App-Cloudflare%20Workers-F38020?style=flat-square&logo=cloudflare&logoColor=white)](https://voyager-sat-tracker.ghosalm816.workers.dev/)
[![Frontend](https://img.shields.io/badge/Frontend-Vite%20%2B%20CesiumJS-6CE5FF?style=flat-square)](https://cesium.com/platform/cesiumjs/)
[![Backend](https://img.shields.io/badge/Backend-Cloudflare%20Worker%20%7C%20FastAPI-2EE59D?style=flat-square)](./backend/API.md)
[![Orbital Model](https://img.shields.io/badge/Propagation-SGP4%20%2F%20SDP4-9E8CFC?style=flat-square)](#scientific-methodology--data-provenance)
[![Data Source](https://img.shields.io/badge/Orbits-CelesTrak%20GP-58B8FF?style=flat-square)](https://celestrak.org/)

> **Live Web App:** https://voyager-sat-tracker.ghosalm816.workers.dev/  
> **Live API Health:** https://voyager-sat-tracker.ghosalm816.workers.dev/api/health  
> **Live Satellite Catalog:** https://voyager-sat-tracker.ghosalm816.workers.dev/api/satellites

VOYAGER SAT TRACKER propagates real NORAD General Perturbations (GP) orbital elements from CelesTrak using **SGP4/SDP4** and renders spacecraft positions, predicted orbital trajectories, ground tracks, and real-time solar day/night lighting on an interactive **CesiumJS 3D Earth** globe.

---

## Key Features

### 3D Earth & Orbital Visualization (CesiumJS)
- **Realistic Day / Night Earth:** Combines NASA GIBS **Blue Marble** shaded relief (day) with **VIIRS Black Marble** city lights (night) driven by real-time UTC solar illumination, blue atmospheric scattering, starfield skybox, Sun, and Moon.
- **Selectable Imagery Modes:** Switch seamlessly between **Orbital** (Blue Marble + VIIRS night lights), **Clouds** (latest complete daily NASA/NOAA-20 VIIRS true-color mosaic over Blue Marble + night lights), and **Map** (OpenStreetMap), with bundled offline **NaturalEarthII** fallback tiles.
- **Multi-Satellite Fleet & Trajectories:** Displays all 12 cataloged satellites simultaneously with color-coded category markers, toggleable fleet labels, tapered 3D future orbital paths, recent calculated movement trails, nadir drop lines, and antimeridian-split surface ground tracks.
- **Smooth Camera & Tracking Controls:** Lock onto any spacecraft with regime-aware camera distances (LEO, MEO, GSO/GEO), fly smoothly between targets, reset to the solar terminator viewpoint, or enter fullscreen.

### Mission-Control Interface
- **Original Aerospace UI:** Built from scratch with modular vanilla ES Modules and pure CSS custom properties (`--vgr-*`), monospace scientific telemetry, and subtle translucent rails that keep the 3D Earth centered.
- **Satellite Directory & Search:** Filter by 6 mission categories or search by spacecraft name, alias, or NORAD catalog ID (press `/` anywhere to jump to search; `Esc` to release camera lock or close settings).
- **Live Propagated Telemetry:** Real-time WGS-84 altitude with logarithmic LEO/MEO/GEO gauge, instantaneous TEME speed, latitude/longitude, 2D equirectangular ground-track plot, perigee/apogee altitudes, Keplerian orbital elements (inclination, period, eccentricity, RAAN, mean anomaly, mean motion), orbital epoch freshness badge, and UTC clock.
- **Responsive Design:** Full-bleed desktop flight deck (`>= 1024px`), 2-column tablet inspector (`768–1023px`), and a 3-tab mobile layout (`Telemetry` / `Mission` / `Directory`).

### Dual-Backend Architecture (Zero-Cost Production + Full Python API)
- **Production Serverless API (`$0/month`):** Runs inside the same Cloudflare Worker as the compiled CesiumJS static assets under `/api/*`, executing `satellite.js` SGP4/SDP4 propagation at the edge with zero cold-sleep delays.
- **Polite Automated GP Sync:** A scheduled GitHub Actions workflow (`.github/workflows/sync-celestrak-gp.yml`) refreshes all 12 satellites every 6 hours in **one** bulk CelesTrak request (`GROUP=active&FORMAT=JSON`) and publishes `gp_snapshot.json` to an orphan `gp-data` branch—backed by Cloudflare Edge Cache and a bundled snapshot fallback.
- **Self-Hosted Python Backend:** Includes a complete FastAPI + `sgp4` + `astropy` backend (`backend/`) with persistent disk GP caching, SQLite calculated-trail history, sliding-window per-IP rate limiting, OpenAPI docs (`/docs`), and Docker/Render/Railway manifests.

---

## Architecture

```mermaid
flowchart LR
  CT["CelesTrak GP<br/>(GROUP=active JSON)"] -->|"1 bulk request / 6h"| GHA["GitHub Actions<br/>sync-celestrak-gp.yml"]
  GHA -->|"force-push snapshot"| GPD["GitHub orphan branch<br/>gp-data/gp_snapshot.json"]
  GPD -->|"30m Edge Cache +<br/>bundled fallback"| CFW["Cloudflare Worker<br/>frontend/worker/index.js<br/>(/api/* SGP4/SDP4)"]
  SPA["Cloudflare Static Assets<br/>Vite + CesiumJS (frontend/dist)"] -->|"Same-origin /api/*"| CFW
  GIBS["NASA GIBS & OSM<br/>Map Imagery Tiles"] --> SPA
  USER["Desktop / Mobile Browser"] --> SPA

  subgraph Local ["Optional Local / Self-Hosted Mode"]
    PY["FastAPI Backend<br/>backend/api.py<br/>(sgp4 + Astropy + SQLite)"]
    DEV["Vite Dev Server<br/>localhost:5173"] -->|"http://127.0.0.1:8000"| PY
    CT -.->|"2h cached GP fetch"| PY
  end
```

---

## Tracked Satellite Catalog

All 12 satellites are verified against NORAD/CelesTrak GP records and defined in [`backend/catalog.json`](./backend/catalog.json) and [`frontend/worker/catalog.js`](./frontend/worker/catalog.js):

| Satellite | NORAD ID | COSPAR ID | Category | Regime | Operator |
|---|---:|---|---|---|---|
| **International Space Station** (`ISS (ZARYA)`) | `25544` | `1998-067A` | Space Stations | LEO | NASA, Roscosmos, ESA, JAXA, CSA |
| **Tiangong Space Station (Tianhe)** (`CSS (TIANHE)`) | `48274` | `2021-035A` | Space Stations | LEO | CMSA |
| **Hubble Space Telescope** (`HST`) | `20580` | `1990-037B` | Space Telescopes | LEO | NASA, ESA |
| **Fermi Gamma-ray Space Telescope** (`FGRST`) | `33053` | `2008-029A` | Space Telescopes | LEO | NASA (with international partners) |
| **NOAA-21 (JPSS-2)** | `54234` | `2022-150A` | Weather | LEO | NOAA, NASA |
| **GOES-18 (GOES-West)** | `51850` | `2022-021A` | Weather | GEO | NOAA, NASA |
| **Landsat 9** | `49260` | `2021-088A` | Earth Observation | LEO | NASA, USGS |
| **Sentinel-2B** | `42063` | `2017-013A` | Earth Observation | LEO | ESA (Copernicus / EU) |
| **TDRS-13 (TDRS-M)** | `42915` | `2017-047A` | Communications | GSO | NASA |
| **Iridium 180** | `43922` | `2019-002A` | Communications | LEO | Iridium Communications Inc. |
| **GPS III SV06 (NAVSTAR 82)** | `55268` | `2023-009A` | Navigation | MEO | United States Space Force |
| **Galileo 27 (GSAT0223)** | `49809` | `2021-116A` | Navigation | MEO | EUSPA, European Union, ESA |

---

## Scientific Methodology & Data Provenance

- **Propagated State vs. Measured Telemetry:** Every position, velocity, orbit curve, ground track, pass prediction, and trail point is a **calculated orbital prediction** (`is_measured_telemetry: false`), never live onboard spacecraft telemetry.
- **SGP4 & SDP4 Models:** Near-Earth satellites (orbital period `< 225 min`, such as ISS, Tiangong, Hubble, Landsat 9) are propagated with **SGP4**; deep-space satellites (period `>= 225 min`, such as GPS III, Galileo, GOES-18, TDRS-13) automatically use **SDP4**.
- **Coordinate Transformations:**
  - **Python Backend:** Transforms SGP4/SDP4 `TEME` positions to Earth-fixed `ITRS` using **Astropy** and derives WGS-84 geodetic latitude, longitude, and altitude.
  - **Cloudflare Worker:** Transforms `TEME` to WGS-84 geodetic via GMST (`satellite.js`), verified across all 12 cataloged orbits to within `0.00 km` altitude and `<= 0.0005°` longitude (~40 m) of the Python Astropy engine.
  - Reported velocity vectors and instantaneous speeds remain in the `TEME` frame (`km/s`).
- **Time Standard & Freshness:** All timestamps and orbital epochs are normalized to **UTC (ISO-8601)**. API responses distinguish **cache freshness** (`cache_stale` / `X-Data-Stale`) from **orbital element epoch age** (`fresh`, `aging`, `stale`) using regime-appropriate thresholds (LEO vs. deep-space MEO/GEO).
- **Pass Predictions:** `/satellites/{norad_id}/passes` computes geometric RF line-of-sight AOS/TCA/LOS windows refined via bisection and golden-section search to `<= 0.5 s`, embedding an explicit `assumptions` block (unobstructed horizon, geometric elevation without atmospheric refraction, no solar/optical lighting or unmodeled maneuvers).

---

## Project Structure

```text
voyager-sat-tracker/
├── .github/workflows/
│   └── sync-celestrak-gp.yml      # 6-hour scheduled bulk CelesTrak GP sync to orphan gp-data branch
├── backend/                       # Python FastAPI + SGP4 + Astropy backend
│   ├── api.py                     # REST endpoints, CORS, rate limiting, security headers
│   ├── catalog.json               # Verified 12-satellite registry
│   ├── config.py                  # Validated environment-based settings
│   ├── orbital_data.py            # Polite CelesTrak GP client with memory + disk caching
│   ├── orbital_engine.py          # Reusable SGP4/SDP4 propagation, Keplerian params & orbit paths
│   ├── passes.py                  # Observer ground-station pass predictor (AOS/TCA/LOS)
│   ├── trail_store.py             # SQLite historical calculated-position store
│   ├── rate_limit.py              # Sliding-window per-IP rate limiter
│   ├── registry.py                # Catalog loader and relevance-ranked search
│   ├── schemas.py                 # Pydantic response models
│   ├── iss_*.py                   # Preserved legacy ISS modules
│   └── API.md                     # Detailed REST API reference
├── frontend/                      # Vite + CesiumJS frontend & Cloudflare Worker backend
│   ├── index.html                 # Application shell
│   ├── vite.config.js             # Vite + vite-plugin-cesium configuration
│   ├── wrangler.jsonc             # Cloudflare Worker + Static Assets configuration
│   ├── public/
│   │   ├── _headers               # Cloudflare CSP, HSTS, and static asset cache headers
│   │   └── favicon.svg            # Delta-meridian VOYAGER icon
│   ├── src/
│   │   ├── main.js                # App bootstrapper
│   │   ├── api.js                 # Fetch client with timeout, single-flight & legacy fallback
│   │   ├── config.js              # Environment config, imagery presets & regime camera profiles
│   │   ├── state.js               # Reactive application store
│   │   ├── scheduler.js           # Adaptive polling, visibility pause & backoff controller
│   │   ├── telemetry.js           # Payload validation, formatting & terminator viewpoint math
│   │   ├── cesium/                # viewer.js, imagery.js, markers.js, tracks.js
│   │   ├── ui/                    # dom.js, controlsView.js, directoryView.js, missionView.js,
│   │   │                          # telemetryView.js, settingsView.js
│   │   ├── visuals/               # plots.js (SVG ground track & altitude gauge), reticles.js
│   │   └── styles/                # tokens.css, base.css, cesium.css, layout.css,
│   │                              # components.css, responsive.css
│   ├── worker/                    # Serverless Cloudflare Worker API (/api/*)
│   │   ├── index.js               # Route dispatcher + ASSETS fallback
│   │   ├── catalog.js             # Synchronized 12-satellite catalog
│   │   ├── gpStore.js             # GitHub gp-data snapshot fetcher, Edge Cache & bundled fallback
│   │   ├── gpSnapshot.json        # Bundled 12-satellite GP fallback snapshot
│   │   ├── orbitalEngine.js       # satellite.js SGP4/SDP4 propagator, orbits & pass predictions
│   │   └── trailStore.js          # Bounded in-isolate recent trail buffer
│   └── tests/                     # Node.js unit & Worker API tests (28 tests)
├── tests/                         # Python pytest suite (43 tests)
├── Dockerfile                     # Production container for optional FastAPI deployment
├── DEPLOYMENT.md                  # Detailed cloud deployment and maintenance guide
├── railway.json / render.yaml     # Optional PaaS backend manifests
└── requirements.txt               # Pinned Python dependencies
```

---

## Quick Start (Local Development)

### Prerequisites
- **Python 3.11+** (tested on Python 3.13 / 3.15)
- **Node.js 20.19+** and **npm**

### 1. Clone the Repository
```bash
git clone https://github.com/Soham-Ghosal/voyager-sat-tracker.git
cd voyager-sat-tracker
```

### 2. Start the Python FastAPI Backend
```bash
python -m venv .venv
# Windows PowerShell:
.\.venv\Scripts\Activate.ps1
# macOS / Linux:
# source .venv/bin/activate

pip install -r requirements.txt
uvicorn backend.api:app --reload --host 127.0.0.1 --port 8000
```
- Interactive Swagger docs: `http://127.0.0.1:8000/docs`
- Health endpoint: `http://127.0.0.1:8000/health`

### 3. Start the Vite Frontend
In a second terminal:
```bash
cd frontend
npm install
npm run dev
```
Open `http://127.0.0.1:5173`. In local development, the frontend automatically connects to `http://127.0.0.1:8000`.

### Keyboard Shortcuts
| Key | Action |
|---|---|
| `/` | Open directory panel and focus satellite search |
| `Esc` | Close settings popover, or release active camera tracking lock |

---

## REST API Overview

On the live Cloudflare deployment, endpoints are mounted under `/api` (e.g. `GET /api/satellites/25544/position`). On the local FastAPI backend, the same paths are served at root (e.g. `GET /satellites/25544/position`). See [`backend/API.md`](./backend/API.md) for full schemas, headers, and error codes.

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/health` | Service health, cache summary, catalog count, and polling guidance (no upstream fetch). |
| `GET` | `/satellites` | Search and filter registered satellites (`q`, `category`, `status`, `orbit_regime`, `operator`, `limit`, `offset`). |
| `GET` | `/satellites/categories` | All 6 satellite categories with descriptions and counts. |
| `GET` | `/satellites/positions` | Concurrent batch positions (`ids`, `category`, `at`, `record_trail`). |
| `GET` | `/satellites/{norad_id}` | Satellite dossier metadata, cache status, and sub-endpoint links. |
| `GET` | `/satellites/{norad_id}/position` | Calculated WGS-84 position, TEME velocity/speed, freshness, and disclaimer (`at`, `record_trail`). |
| `GET` | `/satellites/{norad_id}/orbital-data` | Validated GP elements plus derived Keplerian parameters (period, apogee/perigee, semi-major axis). |
| `GET` | `/satellites/{norad_id}/orbit` | Predicted 3D orbital path and antimeridian-split ground-track segments (`duration_minutes`, `include_past_minutes`, `step_seconds`). |
| `GET` | `/satellites/{norad_id}/passes` | Ground-station pass predictions (`lat`, `lon`, `elevation_m`, `min_elevation_deg`, `days`, `max_passes`). |
| `GET` | `/satellites/{norad_id}/trail` | Recent calculated movement trail (`limit`, `since_minutes`). |
| `GET` | `/satellite/iss` | Preserved legacy ISS position endpoint. |
| `GET` | `/satellite/iss/metadata` | Preserved legacy ISS metadata endpoint. |
| `GET` | `/satellite/iss/orbital-data` | Preserved legacy ISS orbital elements endpoint. |

---

## Configuration

| File | Purpose |
|---|---|
| [`.env.example`](./.env.example) | Local FastAPI backend settings (`VOYAGER_CORS_ORIGINS`, cache TTLs, rate limits, SQLite trail retention). |
| [`.env.production.example`](./.env.production.example) | Production FastAPI settings (`VOYAGER_ENV=production`, JSON logging, persistent `/data` paths). |
| [`frontend/.env.example`](./frontend/.env.example) | Local Vite frontend overrides (`VITE_API_BASE_URL`, refresh cadences, request timeout). |
| [`frontend/.env.production.example`](./frontend/.env.production.example) | Production Cloudflare Worker frontend defaults (`VITE_API_BASE_URL=/api`). |

> **Security:** Never commit `.env` files or private API keys. No Cesium Ion access token is required or embedded anywhere in the application.

---

## Testing & Verification

### Frontend & Cloudflare Worker Tests (28 tests)
```bash
cd frontend
npm test
npm run build
```
Covers API client timeout/single-flight behavior, DOM & CSP contract checks, telemetry formatting/validation, SVG ground-track and altitude gauge plots, reactive store behavior, and all Cloudflare Worker `/api/*` SGP4/SDP4 routes including bundled fallback and cold-outage `503` handling.

### Python Backend Tests (43 tests)
```bash
pip install -r requirements-dev.txt
pytest -q
```
Covers multi-satellite catalog search, SGP4/SDP4 propagation, orbital parameter derivation, orbit paths, pass prediction edge cases, SQLite trail persistence, rate limiting, stale-cache fallback, and legacy ISS compatibility.

---

## Deployment

### Zero-Cost Production Stack (Cloudflare Workers + GitHub Actions)
This repository is configured out of the box to deploy both the Vite/CesiumJS frontend and the `/api/*` orbital backend in a single Cloudflare Worker (`frontend/wrangler.jsonc`):
- **Root directory:** `/frontend`
- **Build command:** `npm run build`
- **Deploy command:** `npx wrangler deploy`
- **Automated GP updates:** Enabled automatically via `.github/workflows/sync-celestrak-gp.yml` (runs every 6 hours and pushes `gp_snapshot.json` to the orphan `gp-data` branch).

### Optional Self-Hosted Python Backend
If you prefer to host the FastAPI + Astropy + SQLite backend separately (Docker, Railway, Render, or a VPS), follow [`DEPLOYMENT.md`](./DEPLOYMENT.md).

---

## Data Sources & Attribution

- **Orbital Elements:** [CelesTrak](https://celestrak.org/) NORAD General Perturbations (GP) OMM data — queried politely within CelesTrak's recommended refresh interval.
- **Earth Imagery:** [NASA GIBS](https://earthdata.nasa.gov/eosdis/science-system-description/eosdis-components/gibs) (Blue Marble Shaded Relief & Bathymetry, VIIRS NOAA-20 Corrected Reflectance True Color, VIIRS City Lights 2012) and [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors.
- **3D Globe Engine:** [CesiumJS](https://cesium.com/platform/cesiumjs/).
- **Orbital Propagation:** [`sgp4`](https://pypi.org/project/sgp4/) + [`Astropy`](https://www.astropy.org/) (Python backend) and [`satellite.js`](https://github.com/shashwatak/satellite-js) (Cloudflare Worker).
