"""Automated tests for VOYAGER SAT TRACKER backend API, caching, config, and SGP4 math."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import importlib
import math
from unittest.mock import MagicMock, patch

from fastapi.testclient import TestClient
import numpy as np
import pytest
import requests

from backend import api, config, iss_data, iss_location

SAMPLE_OMM = {
    "OBJECT_NAME": "ISS (ZARYA)",
    "OBJECT_ID": "1998-067A",
    "EPOCH": "2026-12-17T06:00:00.000000",
    "MEAN_MOTION": 15.50123456,
    "ECCENTRICITY": 0.0006789,
    "INCLINATION": 51.6412,
    "RA_OF_ASC_NODE": 120.3456,
    "ARG_OF_PERICENTER": 90.1234,
    "MEAN_ANOMALY": 45.6789,
    "EPHEMERIS_TYPE": 0,
    "CLASSIFICATION_TYPE": "U",
    "NORAD_CAT_ID": 25544,
    "ELEMENT_SET_NO": 999,
    "REV_AT_EPOCH": 54321,
    "BSTAR": 0.00012345,
    "MEAN_MOTION_DOT": 0.00015,
    "MEAN_MOTION_DDOT": 0.0,
}


@pytest.fixture(autouse=True)
def reset_caches(monkeypatch):
    iss_data.clear_iss_cache()
    iss_location.clear_satrec_cache()
    monkeypatch.setattr(iss_data, "CACHE_DURATION", 3600)
    monkeypatch.setattr(iss_data, "STALE_CACHE_MAX_AGE", 604800)
    monkeypatch.setattr(iss_data, "FAILURE_RETRY_SECONDS", 30)
    yield
    iss_data.clear_iss_cache()
    iss_location.clear_satrec_cache()


@pytest.fixture()
def client():
    return TestClient(api.app)


def test_home_endpoint(client):
    response = client.get("/")
    assert response.status_code == 200
    assert response.json() == {
        "project": "VOYAGER SAT TRACKER",
        "description": "ISS Satellite tracking",
        "status": "Online",
    }


def test_health_endpoint_does_not_hit_upstream(client):
    with patch.object(iss_data, "get_iss_data") as mock_fetch:
        response = client.get("/health")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "Healthy"
    assert body["backend"] == "FastAPI"
    assert body["server"] == "Uvicorn"
    assert body["orbital_cache"]["populated"] is False
    mock_fetch.assert_not_called()


def test_metadata_endpoint(client):
    response = client.get("/satellite/iss/metadata")
    assert response.status_code == 200
    body = response.json()
    assert body["norad_id"] == 25544
    assert body["cospar_id"] == "1998-067A"
    assert body["short_name"] == "ISS"
    assert body["status"] == "Active"


def test_iss_position_and_orbital_data_share_single_upstream_fetch(client):
    call_count = 0

    def slow_fetch():
        nonlocal call_count
        call_count += 1
        return dict(SAMPLE_OMM)

    with patch.object(iss_data, "get_iss_data", side_effect=slow_fetch):
        with ThreadPoolExecutor(max_workers=6) as pool:
            futures = [
                pool.submit(client.get, "/satellite/iss" if i % 2 == 0 else "/satellite/iss/orbital-data")
                for i in range(6)
            ]
            responses = [future.result() for future in futures]

    assert call_count == 1
    assert all(res.status_code == 200 for res in responses)

    pos = responses[0].json()
    assert pos["satellite"] == "ISS (ZARYA)"
    assert pos["norad_id"] == 25544
    assert -90.0 <= pos["latitude"] <= 90.0
    assert -180.0 <= pos["longitude"] <= 180.0
    assert 150.0 <= pos["altitude_km"] <= 700.0
    assert len(pos["velocity"]) == 3
    assert all(math.isfinite(v) for v in pos["velocity"])
    assert pos["data_stale"] is False
    assert responses[0].headers["X-Data-Stale"] == "false"

    orb = responses[1].json()
    assert orb["satellite"] == "ISS (ZARYA)"
    assert orb["norad_id"] == 25544
    assert orb["object_id"] == "1998-067A"
    assert orb["epoch"] == SAMPLE_OMM["EPOCH"]
    assert math.isclose(orb["inclination"], SAMPLE_OMM["INCLINATION"])
    assert orb["data_stale"] is False


def test_cached_data_returns_defensive_copy():
    with patch.object(iss_data, "get_iss_data", return_value=dict(SAMPLE_OMM)):
        first = iss_data.get_cached_iss_data()
        first["OBJECT_NAME"] = "MUTATED"
        second = iss_data.get_cached_iss_data()
    assert second["OBJECT_NAME"] == "ISS (ZARYA)"


def test_celestrak_unavailable_with_no_cache_returns_503_and_respects_cooldown(client):
    with patch.object(
        iss_data,
        "get_iss_data",
        side_effect=iss_data.UpstreamUnavailableError("connection refused"),
    ) as mock_fetch:
        first = client.get("/satellite/iss")
        second = client.get("/satellite/iss/orbital-data")

    assert first.status_code == 503
    assert second.status_code == 503
    assert "Retry-After" in first.headers
    # Raw upstream details must not leak to API clients.
    assert "connection refused" not in first.json()["detail"].lower()
    # Second call occurs within failure retry cooldown, so upstream is hit only once.
    assert mock_fetch.call_count == 1

    health = client.get("/health").json()
    assert health["status"] == "Healthy"
    assert health["orbital_cache"]["populated"] is False
    assert health["orbital_cache"]["last_error"] is not None


def test_celestrak_unavailable_after_expiry_serves_stale_real_cache(client, monkeypatch):
    fake_clock = [1000.0]
    monkeypatch.setattr(iss_data.time, "monotonic", lambda: fake_clock[0])
    monkeypatch.setattr(iss_data, "CACHE_DURATION", 60)

    with patch.object(iss_data, "get_iss_data", return_value=dict(SAMPLE_OMM)):
        initial = client.get("/satellite/iss")
    assert initial.status_code == 200
    assert initial.json()["data_stale"] is False

    # Advance past cache TTL while CelesTrak fails.
    fake_clock[0] = 1120.0
    with patch.object(
        iss_data,
        "get_iss_data",
        side_effect=iss_data.UpstreamUnavailableError("503 from upstream"),
    ) as mock_fetch:
        stale_pos = client.get("/satellite/iss")
        stale_orb = client.get("/satellite/iss/orbital-data")

    assert stale_pos.status_code == 200
    assert stale_pos.json()["data_stale"] is True
    assert stale_pos.json()["warning"]
    assert stale_pos.headers["X-Data-Stale"] == "true"
    assert stale_orb.status_code == 200
    assert stale_orb.json()["data_stale"] is True
    assert mock_fetch.call_count == 1


def test_invalid_celestrak_payload_returns_502(client):
    with patch.object(
        iss_data,
        "get_iss_data",
        side_effect=iss_data.InvalidOrbitalDataError("missing EPOCH"),
    ):
        response = client.get("/satellite/iss/orbital-data")
    assert response.status_code == 502
    assert "missing EPOCH" not in response.json()["detail"]


def test_get_iss_data_handles_non_json_and_empty_and_timeout():
    mock_resp = MagicMock()
    mock_resp.raise_for_status.return_value = None
    mock_resp.json.side_effect = ValueError("No JSON")
    with patch.object(iss_data._session, "get", return_value=mock_resp):
        with pytest.raises(iss_data.InvalidOrbitalDataError):
            iss_data.get_iss_data()

    mock_resp.json.side_effect = None
    mock_resp.json.return_value = []
    with patch.object(iss_data._session, "get", return_value=mock_resp):
        with pytest.raises(iss_data.InvalidOrbitalDataError):
            iss_data.get_iss_data()

    with patch.object(iss_data._session, "get", side_effect=requests.Timeout("slow")):
        with pytest.raises(iss_data.UpstreamUnavailableError):
            iss_data.get_iss_data()


@pytest.mark.parametrize(
    "bad_override",
    [
        {"MEAN_MOTION": 0},
        {"ECCENTRICITY": 1.2},
        {"INCLINATION": 190.0},
        {"EPOCH": ""},
        {"NORAD_CAT_ID": -5},
        {"RA_OF_ASC_NODE": float("nan")},
    ],
)
def test_validate_iss_record_rejects_bad_values(bad_override):
    record = dict(SAMPLE_OMM, **bad_override)
    with pytest.raises(iss_data.InvalidOrbitalDataError):
        iss_data.validate_iss_record(record)


def test_calculate_iss_position_deterministic_and_uses_native_floats():
    fixed_time = datetime(2026, 12, 17, 12, 0, 0, tzinfo=timezone.utc)
    result = iss_location.calculate_iss_position(dict(SAMPLE_OMM), at_time=fixed_time)
    assert type(result["latitude"]) is float
    assert type(result["longitude"]) is float
    assert type(result["altitude_km"]) is float
    assert result["time_utc"] == "2026-12-17T12:00:00+00:00"
    assert result["norad_id"] == 25544


def test_make_json_safe_converts_numpy_and_rejects_non_finite():
    converted = api.make_json_safe(
        {
            "scalar": np.float64(42.5),
            "array": np.array([1.0, 2.0]),
            "dt": datetime(2026, 12, 17, tzinfo=timezone.utc),
        }
    )
    assert converted == {
        "scalar": 42.5,
        "array": [1.0, 2.0],
        "dt": "2026-12-17T00:00:00+00:00",
    }

    with pytest.raises(ValueError):
        api.make_json_safe({"bad": float("nan")})
    with pytest.raises(ValueError):
        api.make_json_safe(np.float64(np.inf))


def test_cors_allows_dev_and_preview_origins_without_credentials(client):
    for origin in ("http://localhost:5173", "http://127.0.0.1:4173"):
        response = client.get("/health", headers={"Origin": origin})
        assert response.status_code == 200
        assert response.headers.get("access-control-allow-origin") == origin
        assert response.headers.get("access-control-allow-credentials") is None

    disallowed = client.get("/health", headers={"Origin": "https://evil.example"})
    assert disallowed.headers.get("access-control-allow-origin") is None


def test_config_handles_invalid_env_values(monkeypatch):
    monkeypatch.setenv("VOYAGER_CACHE_DURATION_SECONDS", "not-a-number")
    monkeypatch.setenv("VOYAGER_FAILURE_RETRY_SECONDS", "-10")
    monkeypatch.setenv("VOYAGER_CORS_ORIGINS", " https://a.example/ , https://b.example ")
    monkeypatch.setenv("VOYAGER_CELESTRAK_URL", "ftp://invalid.example")
    monkeypatch.setenv("VOYAGER_IERS_AUTO_DOWNLOAD", "true")

    loaded = config.load_settings()
    assert loaded.cache_duration_seconds == 7200
    assert loaded.failure_retry_seconds == 0
    assert loaded.cors_origins == ("https://a.example", "https://b.example")
    assert loaded.celestrak_url == config.DEFAULT_CELESTRAK_URL
    assert loaded.iers_auto_download is True


def test_script_modules_have_no_import_side_effects():
    with patch.object(iss_data, "get_iss_data") as mock_fetch:
        importlib.import_module("backend.iss_position")
        importlib.import_module("backend.main")
    mock_fetch.assert_not_called()
