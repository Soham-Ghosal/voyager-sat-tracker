# VOYAGER SAT TRACKER — Production Deployment Guide

## Recommended Architecture

| Component | Recommended Provider | Alternative | Why |
|---|---|---|---|
| **Backend API** (FastAPI + SGP4 + Astropy + SQLite/JSON GP cache) | **Railway Hobby** (~\$5/mo credit, metered RAM/CPU + \$0.15/GB volume) or **Render Starter** (\$7/mo flat + \$0.25/GB disk = \$7.25/mo) | **Fly.io** (`shared-cpu-2x` 512 MB ~\$4.39/mo + \$0.15/GB volume) | Always-on container with **>= 512 MB RAM** (for NumPy/Astropy) and a **persistent `/data` disk** so the 2-hour CelesTrak GP cache and SQLite trails survive restarts without re-fetching or hitting CelesTrak rate limits. |
| **Frontend** (Vite + CesiumJS, 348 files / 12.65 MB static `dist/`) | **Cloudflare Pages** (\$0, unlimited static bandwidth, commercial allowed) | **Vercel Hobby** (\$0, 100 GB/mo, non-commercial only) or **Netlify** (\$0, 300 credits/mo ≈ 15 GB bandwidth) | Global edge CDN with automatic HTTPS. Unlimited bandwidth on Cloudflare Pages avoids throttling from Cesium's ~5.8 MB `Cesium.js` bundle. |

> **Why not a free-tier backend or serverless function?**
> - Free container tiers (e.g., Render Free) spin down after inactivity (~50 s cold start) and **do not support persistent disks**.
> - Serverless functions have ephemeral filesystems; cold starts would repeatedly query CelesTrak without an external Redis/Blob cache, risking IP rate-limiting under CelesTrak's 2-hour GP policy.
> - **256 MB RAM** is too tight for Astropy + NumPy + 7-day vectorized pass calculations; provision **at least 512 MB RAM** and keep **`--workers 1`** (FastAPI serves sync endpoints concurrently on a threadpool while sharing one in-memory GP lock/cache and rate limiter).

---

## Step 1 — Deploy the Backend

### Option A: Railway (Dockerfile + Volume)
1. Create a new project in Railway → **Deploy from GitHub repo** (`Soham-Ghosal/voyager-sat-tracker`).
2. Railway automatically detects `railway.json` and `Dockerfile`.
3. Add a **Volume** mounted at `/data` (1 GB is ample).
   - *Note:* Railway mounts volumes as `root:root` by default; if the non-root `voyager` user cannot write `/data`, either set `RAILWAY_RUN_UID=0` or adjust mount ownership per Railway's volume documentation.
4. Add environment variables from `.env.production.example` (leave `VOYAGER_CORS_ORIGINS` as a placeholder until Step 2 gives you the frontend URL).
5. Generate a public HTTPS domain (e.g., `https://voyager-api.up.railway.app`).

### Option B: Render (Blueprint `render.yaml`)
1. In Render → **New + → Blueprint**, connect `Soham-Ghosal/voyager-sat-tracker`.
2. Render reads `render.yaml` (`starter` plan, 1 GB disk at `/data`, health check `/health`).
3. Supply `VOYAGER_CORS_ORIGINS` once the frontend URL is created (and redeploy/save).
4. Copy the assigned HTTPS URL (e.g., `https://voyager-sat-tracker-api.onrender.com`).

---

## Step 2 — Deploy the Frontend

### Option A: Cloudflare Pages (Recommended)
1. Cloudflare Dashboard → **Workers & Pages → Create → Pages → Connect to Git**.
2. Configure build settings:
   - **Root directory:** `frontend`
   - **Build command:** `npm ci && npm run build`
   - **Build output directory:** `dist`
3. Add environment variable:
   - `NODE_VERSION` = `22`
   - `VITE_API_BASE_URL` = `https://<your-backend-domain>` (no trailing slash)
4. Deploy. `frontend/public/_headers` is applied automatically for security headers, CSP, and immutable `/assets/*` caching.

### Option B: Vercel
1. Import the repository in Vercel with **Root Directory** set to `frontend`.
2. Vercel detects `frontend/vercel.json` automatically.
3. Add `VITE_API_BASE_URL` = `https://<your-backend-domain>` in Project Settings → Environment Variables (Production).
4. Deploy.

### Option C: Netlify
1. Import the repository in Netlify with **Base directory** set to `frontend`.
2. Netlify reads `frontend/netlify.toml` and `frontend/public/_headers`.
3. Add `VITE_API_BASE_URL` = `https://<your-backend-domain>` and deploy.

---

## Step 3 — Lock Down Backend CORS

Once the frontend has its final HTTPS URL (e.g., `https://voyager-sat-tracker.pages.dev` or a custom domain):
1. Set `VOYAGER_CORS_ORIGINS` on the backend to that **exact** HTTPS origin (no trailing slash; comma-separate multiple origins if needed).
2. Never use `*` in production if avoidable, and never include `http://localhost:*`.

---

## Step 4 — Post-Deployment Verification Checklist

Replace `<API>` and `<WEB>` with your deployed HTTPS URLs:

1. `curl -sS https://<API>/health` → HTTP 200, `"status": "Healthy"`, `"catalog_count": 12`.
2. `curl -sS https://<API>/satellites` → HTTP 200, 12 satellites across 6 categories.
3. `curl -sS https://<API>/satellites/25544/position` → HTTP 200, `is_measured_telemetry: false`, valid UTC & WGS-84 values (or `503` with `Retry-After` if CelesTrak is temporarily unreachable).
4. `curl -sS https://<API>/satellites/25544/orbital-data` → HTTP 200, `derived_parameters` populated, served from shared cache.
5. `curl -sS -o /dev/null -w "%{http_code}\n" https://<API>/satellites/99999` → `404`.
6. `curl -sS -I -H "Origin: https://<WEB>" https://<API>/health` → includes `access-control-allow-origin: https://<WEB>` and `strict-transport-security`.
7. `curl -sS -I -H "Origin: https://untrusted.example" https://<API>/health` → omits `access-control-allow-origin`.
8. Open `https://<API>/docs` for Swagger UI.
9. Open `https://<WEB>` in desktop and mobile browsers: verify HTTPS padlock, zero console/CSP errors, 3D Earth & NASA GIBS day/night imagery, satellite search/selection, orbit & ground-track toggles, tracking mode, and responsive mobile tabs.

---

## Local Development (Unchanged)

```bash
# Backend (Terminal 1, from repo root)
uvicorn backend.api:app --reload --host 127.0.0.1 --port 8000

# Frontend (Terminal 2)
cd frontend && npm run dev
```

With `VOYAGER_ENV` unset (defaults to `development`), local CORS allows ports `5173` and `4173`, and the frontend defaults to `http://127.0.0.1:8000` when served on `localhost` / `127.0.0.1`.

## Maintenance & Scaling Notes

- **Astropy IERS data:** Update `astropy-iers-data` in `requirements.txt` periodically (every few months) so Earth orientation predictions stay maximally accurate without enabling runtime `VOYAGER_IERS_AUTO_DOWNLOAD`.
- **Scaling past 1 worker:** Because GP cache locks, cooldowns, and rate-limit buckets are stored in memory (with JSON disk persistence), keep `--workers 1`. Moving to multiple workers or instances requires replacing those stores with a shared backend such as Redis + PostgreSQL.
