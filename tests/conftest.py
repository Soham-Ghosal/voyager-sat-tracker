"""Shared pytest fixtures isolating caches, SQLite trail storage, and rate limits."""

import pytest

from backend import api, iss_data, orbital_data, orbital_engine
from backend.trail_store import TrailStore


@pytest.fixture(autouse=True)
def isolate_runtime_state(monkeypatch):
    """Keep tests hermetic: in-memory trail store, empty caches, fresh rate limiter."""
    test_trail = TrailStore(db_path=":memory:", enabled=True, min_sample_interval_seconds=0.0)
    monkeypatch.setattr(api, "trail_store", test_trail)
    monkeypatch.setattr(orbital_data.default_store, "disk_cache_path", None)
    monkeypatch.setattr(orbital_data.default_store, "_min_upstream_interval", 0.0)

    orbital_data.default_store.clear()
    iss_data.clear_iss_cache()
    orbital_engine.clear_satrec_cache()
    api.rate_limiter.reset()

    yield

    test_trail.close()
    orbital_data.default_store.clear()
    iss_data.clear_iss_cache()
    orbital_engine.clear_satrec_cache()
    api.rate_limiter.reset()
