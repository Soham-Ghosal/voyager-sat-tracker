# Production container for VOYAGER SAT TRACKER FastAPI backend
FROM python:3.13-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    VOYAGER_ENV=production \
    VOYAGER_LOG_FORMAT=json \
    VOYAGER_GP_CACHE_PATH=/data/gp_cache.json \
    VOYAGER_TRAIL_DB_PATH=/data/voyager_trails.sqlite3 \
    PORT=8000

WORKDIR /app

# Create non-root runtime user and persistent data directory
RUN groupadd --system voyager \
    && useradd --system --gid voyager --home /app --shell /sbin/nologin voyager \
    && mkdir -p /data \
    && chown -R voyager:voyager /app /data

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY --chown=voyager:voyager backend ./backend

USER voyager

EXPOSE 8000

# Single lightweight check against /health (makes zero upstream CelesTrak calls)
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD python -c "import os, urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.getenv(\"PORT\", \"8000\")}/health', timeout=3)" || exit 1

# Keep --workers 1 so in-memory GP locks/cache, rate-limit buckets, and SQLite WAL
# are shared consistently across all requests (FastAPI runs sync routes on a threadpool).
CMD ["sh", "-c", "exec uvicorn backend.api:app --host 0.0.0.0 --port ${PORT:-8000} --workers 1 --proxy-headers --forwarded-allow-ips='*'"]
