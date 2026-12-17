"""Thread-safe in-memory sliding-window rate limiter middleware for FastAPI."""

from collections import deque
import math
import threading
import time
from typing import Callable

from fastapi import Request
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware

EXEMPT_PATHS = frozenset({"/docs", "/docs/oauth2-redirect", "/redoc", "/openapi.json"})
EXPENSIVE_SUFFIXES = ("/passes", "/orbit", "/satellites/positions")


class SlidingWindowRateLimiter:
    """In-memory per-client sliding-window limiter using a monotonic clock."""

    def __init__(
        self,
        *,
        enabled: bool = True,
        default_limit: int = 120,
        expensive_limit: int = 30,
        window_seconds: int = 60,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.enabled = enabled
        self.default_limit = max(1, int(default_limit))
        self.expensive_limit = max(1, int(expensive_limit))
        self.window_seconds = max(1, int(window_seconds))
        self._clock = clock
        self._lock = threading.Lock()
        self._buckets: dict[tuple[str, str], deque[float]] = {}
        self._last_prune = clock()

    def _prune_unlocked(self, now: float) -> None:
        if now - self._last_prune < self.window_seconds:
            return
        cutoff = now - self.window_seconds
        stale_keys = [
            key
            for key, timestamps in self._buckets.items()
            if not timestamps or timestamps[-1] <= cutoff
        ]
        for key in stale_keys:
            del self._buckets[key]
        self._last_prune = now

    def check(self, client_id: str, *, tier: str = "standard") -> tuple[bool, int, int, int]:
        """
        Record a request attempt and return (allowed, limit, remaining, reset_seconds).
        """
        limit = self.expensive_limit if tier == "expensive" else self.default_limit
        if not self.enabled:
            return True, limit, limit, 0

        now = self._clock()
        cutoff = now - self.window_seconds
        bucket_key = (client_id, tier)

        with self._lock:
            self._prune_unlocked(now)
            timestamps = self._buckets.get(bucket_key)
            if timestamps is None:
                timestamps = deque()
                self._buckets[bucket_key] = timestamps

            while timestamps and timestamps[0] <= cutoff:
                timestamps.popleft()

            if len(timestamps) >= limit:
                retry_after = max(1, int(math.ceil((timestamps[0] + self.window_seconds) - now)))
                return False, limit, 0, retry_after

            timestamps.append(now)
            remaining = max(0, limit - len(timestamps))
            reset_seconds = max(1, int(math.ceil((timestamps[0] + self.window_seconds) - now)))
            return True, limit, remaining, reset_seconds

    def reset(self) -> None:
        """Clear all client buckets (primarily for tests)."""
        with self._lock:
            self._buckets.clear()
            self._last_prune = self._clock()


class RateLimitMiddleware(BaseHTTPMiddleware):
    """Applies tiered sliding-window rate limits and emits standard X-RateLimit headers."""

    def __init__(
        self,
        app,
        *,
        limiter: SlidingWindowRateLimiter,
        trust_proxy_headers: bool = False,
    ) -> None:
        super().__init__(app)
        self.limiter = limiter
        self.trust_proxy_headers = trust_proxy_headers

    def _client_key(self, request: Request) -> str:
        if self.trust_proxy_headers:
            forwarded = request.headers.get("x-forwarded-for", "")
            first = forwarded.split(",")[0].strip()
            if first:
                return first
        return request.client.host if request.client and request.client.host else "unknown"

    @staticmethod
    def _tier_for_path(path: str) -> str:
        if path == "/satellites/positions" or path.endswith(("/passes", "/orbit")):
            return "expensive"
        return "standard"

    async def dispatch(self, request: Request, call_next):
        if request.method == "OPTIONS" or request.url.path in EXEMPT_PATHS:
            return await call_next(request)

        tier = self._tier_for_path(request.url.path)
        allowed, limit, remaining, reset_seconds = self.limiter.check(
            self._client_key(request), tier=tier
        )

        if not allowed:
            return JSONResponse(
                status_code=429,
                content={
                    "detail": (
                        f"Rate limit exceeded ({limit} requests per "
                        f"{self.limiter.window_seconds}s for {tier} endpoints). "
                        f"Retry after {reset_seconds}s."
                    )
                },
                headers={
                    "X-RateLimit-Limit": str(limit),
                    "X-RateLimit-Remaining": "0",
                    "X-RateLimit-Reset": str(reset_seconds),
                    "Retry-After": str(reset_seconds),
                },
            )

        response = await call_next(request)
        if self.limiter.enabled:
            response.headers["X-RateLimit-Limit"] = str(limit)
            response.headers["X-RateLimit-Remaining"] = str(remaining)
            response.headers["X-RateLimit-Reset"] = str(reset_seconds)
        return response
