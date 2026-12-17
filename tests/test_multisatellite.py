"""Automated tests for VOYAGER SAT TRACKER multi-satellite system."""

from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import datetime, timedelta, timezone
import json
import threading
from unittest.mock import MagicMock, patch

from fastapi.testclient import TestClient
import pytest

from backend import api, iss_data, orbital_data, orbital_engine
from backend.orbital_data import OrbitalDataStore, SatelliteDataNotFoundError
from backend.rate_limit import SlidingWindowRateLimiter
from backend.registry import SatelliteCategory, SatelliteRegistry
from backend.trail_store import TrailStore

# Real CelesTrak GP/OMM snapshots (captured 2026-12-17) spanning LEO, MEO, and GEO/GSO.
ISS_OMM = {
    "OBJECT_NAME": "ISS (ZARYA)",
    "OBJECT_ID": "1998-067A",
    "EPOCH": "2026-12-17T09:14:42.862848",
    "MEAN_MOTION": 15.49907287,
    "ECCENTRICITY": 0.0006957,
    "INCLINATION": 51.6313,
    "RA_OF_ASC_NODE": 113.3899,
    "ARG_OF_PERICENTER": 138.0477,
    "MEAN_ANOMALY": 222.1046,
    "EPHEMERIS_TYPE": 0,
    "CLASSIFICATION_TYPE": "U",
    "NORAD_CAT_ID": 25544,
    "ELEMENT_SET_NO": 999,
    "REV_AT_EPOCH": 54400,
    "BSTAR": 0.00018,
    "MEAN_MOTION_DOT": 0.00011,
    "MEAN_MOTION_DDOT": 0.0,
}

HST_OMM = {
    "OBJECT_NAME": "HST",
    "OBJECT_ID": "1990-037B",
    "EPOCH": "2026-12-17T02:25:22.353024",
    "MEAN_MOTION": 15.32645742,
    "ECCENTRICITY": 0.0002212,
    "INCLINATION": 28.4729,
    "RA_OF_ASC_NODE": 42.1,
    "ARG_OF_PERICENTER": 12.4,
    "MEAN_ANOMALY": 300.2,
    "EPHEMERIS_TYPE": 0,
    "CLASSIFICATION_TYPE": "U",
    "NORAD_CAT_ID": 20580,
    "ELEMENT_SET_NO": 999,
    "REV_AT_EPOCH": 99900,
    "BSTAR": 0.00009,
    "MEAN_MOTION_DOT": 0.00005,
    "MEAN_MOTION_DDOT": 0.0,
}

GOES18_OMM = {
    "OBJECT_NAME": "GOES 18",
    "OBJECT_ID": "2022-021A",
    "EPOCH": "2026-12-17T11:44:50.087040",
    "MEAN_MOTION": 1.00271884,
    "ECCENTRICITY": 0.0000389,
    "INCLINATION": 0.078,
    "RA_OF_ASC_NODE": 75.0,
    "ARG_OF_PERICENTER": 120.0,
    "MEAN_ANOMALY": 100.0,
    "EPHEMERIS_TYPE": 0,
    "CLASSIFICATION_TYPE": "U",
    "NORAD_CAT_ID": 51850,
    "ELEMENT_SET_NO": 999,
    "REV_AT_EPOCH": 1750,
    "BSTAR": 0.0,
    "MEAN_MOTION_DOT": 0.0,
    "MEAN_MOTION_DDOT": 0.0,
}

GPS_OMM = {
    "OBJECT_NAME": "NAVSTAR 82 (USA 343)",
    "OBJECT_ID": "2023-009A",
    "EPOCH": "2026-12-17T09:28:44.823936",
    "MEAN_MOTION": 2.00557771,
    "ECCENTRICITY": 0.0005595,
    "INCLINATION": 55.1448,
    "RA_OF_ASC_NODE": 200.0,
    "ARG_OF_PERICENTER": 45.0,
    "MEAN_ANOMALY": 15.0,
    "EPHEMERIS_TYPE": 0,
    "CLASSIFICATION_TYPE": "U",
    "NORAD_CAT_ID": 55268,
    "ELEMENT_SET_NO": 999,
    "REV_AT_EPOCH": 2860,
    "BSTAR": 0.0,
    "MEAN_MOTION_DOT": 0.0,
    "MEAN_MOTION_DDOT": 0.0,
}

GALILEO_OMM = {
    "OBJECT_NAME": "GSAT0223 (GALILEO 27)",
    "OBJECT_ID": "2021-116A",
    "EPOCH": "2026-12-14T08:45:29.264256",
    "MEAN_MOTION": 1.70476005,
    "ECCENTRICITY": 0.0004365,
    "INCLINATION": 57.0879,
    "RA_OF_ASC_NODE": 150.0,
    "ARG_OF_PERICENTER": 30.0,
    "MEAN_ANOMALY": 90.0,
    "EPHEMERIS_TYPE": 0,
    "CLASSIFICATION_TYPE": "U",
    "NORAD_CAT_ID": 49809,
    "ELEMENT_SET_NO": 999,
    "REV_AT_EPOCH": 3100,
    "BSTAR": 0.0,
    "MEAN_MOTION_DOT": 0.0,
    "MEAN_MOTION_DDOT": 0.0,
}

FIXTURES_BY_ID = {
    25544: ISS_OMM,
    20580: HST_OMM,
    51850: GOES18_OMM,
    55268: GPS_OMM,
    49809: GALILEO_OMM,
}


def _fake_fetch(norad_id: int):
    rec = FIXTURES_BY_ID.get(norad_id)
    if rec is None:
        raise SatelliteDataNotFoundError(f"No GP data for {norad_id}")
    return dict(rec)


@pytest.fixture()
def client():
    return TestClient(api.app)


# ==========================================
# REGISTRY & CATALOG ENDPOINTS
# ==========================================


def test_list_satellites_and_categories(client):
    res = client.get("/satellites")
    assert res.status_code == 200
    body = res.json()
    assert body["total"] == 12
    assert body["returned"] == 12
    assert len(body["categories"]) == 6
    category_ids = {c["id"] for c in body["categories"]}
    assert category_ids == {c.value for c in SatelliteCategory}
    assert all(c["count"] >= 2 for c in body["categories"])

    cats = client.get("/satellites/categories").json()
    assert cats["total_satellites"] == 12


def test_search_and_filter_satellites(client):
    # Alias & relevance-ranked search (exact alias HST ranks ahead of TDRS-13 description mention)
    hubble = client.get("/satellites", params={"q": "Hubble"}).json()
    assert hubble["satellites"][0]["norad_id"] == 20580
    assert 42915 in [s["norad_id"] for s in hubble["satellites"]]

    tiangong = client.get("/satellites", params={"q": "Tiangong"}).json()
    assert [s["norad_id"] for s in tiangong["satellites"]] == [48274]

    # NORAD ID substring search
    iss = client.get("/satellites", params={"q": "25544"}).json()
    assert [s["norad_id"] for s in iss["satellites"]] == [25544]

    # COSPAR ID search
    sentinel = client.get("/satellites", params={"q": "2017-013A"}).json()
    assert [s["norad_id"] for s in sentinel["satellites"]] == [42063]

    # Category + orbit_regime + pagination
    weather = client.get("/satellites", params={"category": "weather"}).json()
    assert {s["norad_id"] for s in weather["satellites"]} == {54234, 51850}

    geo = client.get("/satellites", params={"orbit_regime": "geo"}).json()
    assert [s["norad_id"] for s in geo["satellites"]] == [51850]

    esa = client.get("/satellites", params={"operator": "ESA"}).json()
    assert 42063 in {s["norad_id"] for s in esa["satellites"]}

    paged = client.get("/satellites", params={"limit": 3, "offset": 2}).json()
    assert paged["total"] == 12
    assert paged["returned"] == 3

    # Invalid category enum -> 422
    bad = client.get("/satellites", params={"category": "aliens"})
    assert bad.status_code == 422


def test_satellite_detail_and_validation(client):
    res = client.get("/satellites/20580")
    assert res.status_code == 200
    body = res.json()
    assert body["name"] == "Hubble Space Telescope"
    assert body["cospar_id"] == "1990-037B"
    assert body["cache_status"]["populated"] is False
    assert body["endpoints"]["passes"] == "/satellites/20580/passes"

    # Unregistered valid NORAD ID -> 404 by default
    assert client.get("/satellites/99999").status_code == 404
    assert client.get("/satellites/99999/position").status_code == 404

    # Invalid NORAD IDs -> 422
    for bad_id in ("0", "-10", "abc", "1000000"):
        assert client.get(f"/satellites/{bad_id}").status_code == 422
        assert client.get(f"/satellites/{bad_id}/position").status_code == 422


def test_registry_rejects_duplicates_and_missing_files(tmp_path):
    with pytest.raises(FileNotFoundError):
        SatelliteRegistry.from_file(tmp_path / "missing.json")

    dup_file = tmp_path / "dup.json"
    record = {
        "name": "Test Sat",
        "short_name": "TS",
        "norad_id": 25544,
        "category": "space_station",
        "orbit_regime": "LEO",
        "mission_description": "Test",
        "orbital_data_source": "CelesTrak GP",
    }
    dup_file.write_text(json.dumps([record, record]), encoding="utf-8")
    with pytest.raises(ValueError, match="Duplicate NORAD ID"):
        SatelliteRegistry.from_file(dup_file)


# ==========================================
# POSITION, ORBITAL DATA & SCIENTIFIC LABELS
# ==========================================


def test_multi_satellite_positions_leo_meo_geo(client):
    fixed = "2026-12-17T18:00:00Z"
    with patch.object(orbital_data.default_store, "fetch_gp_record", side_effect=_fake_fetch):
        for nid, expected_model, alt_min, alt_max in (
            (25544, "SGP4", 350, 480),
            (20580, "SGP4", 400, 560),
            (55268, "SDP4", 19500, 21000),
            (51850, "SDP4", 35500, 36100),
        ):
            res = client.get(f"/satellites/{nid}/position", params={"at": fixed})
            assert res.status_code == 200
            body = res.json()
            assert body["norad_id"] == nid
            assert body["classification"] == "predicted_orbital_position"
            assert body["is_measured_telemetry"] is False
            assert body["time_standard"] == "UTC"
            assert body["propagation_model"] == expected_model
            assert alt_min <= body["altitude_km"] <= alt_max
            assert body["speed_km_s"] > 0
            assert "not direct measured satellite telemetry" in body["disclaimer"].lower()
            assert res.headers["X-Element-Status"] == "fresh"

    assert client.get("/satellites/25544/position", params={"at": "not-a-timestamp"}).status_code == 422


def test_orbital_data_derived_parameters_and_regime_classification(client):
    with patch.object(orbital_data.default_store, "fetch_gp_record", side_effect=_fake_fetch):
        iss = client.get("/satellites/25544/orbital-data").json()
        assert iss["is_measured_telemetry"] is False
        assert iss["epoch_utc"].endswith("+00:00")
        assert 92.0 <= iss["derived_parameters"]["orbital_period_minutes"] <= 94.0
        assert iss["derived_parameters"]["orbit_regime_inferred"] == "LEO"
        assert iss["derived_parameters"]["propagation_model"] == "SGP4"
        assert iss["derived_parameters"]["apogee_altitude_km"] >= iss["derived_parameters"]["perigee_altitude_km"]

        goes = client.get("/satellites/51850/orbital-data").json()
        assert 1430.0 <= goes["derived_parameters"]["orbital_period_minutes"] <= 1442.0
        assert goes["derived_parameters"]["orbit_regime_inferred"] == "GEO"
        assert goes["derived_parameters"]["propagation_model"] == "SDP4"

        gps = client.get("/satellites/55268/orbital-data").json()
        assert gps["derived_parameters"]["orbit_regime_inferred"] == "MEO"
        assert gps["derived_parameters"]["propagation_model"] == "SDP4"


def test_regime_aware_element_freshness():
    at = datetime(2026, 12, 17, 18, 0, 0, tzinfo=timezone.utc)

    # 3.4-day-old Galileo MEO record is still fresh (< 168h deep-space threshold).
    gal = orbital_engine.assess_element_freshness(GALILEO_OMM, at_time=at)
    assert gal.status == "fresh"
    assert gal.warning is None

    # Same 3.4-day age on LEO ISS is aging (>= 48h LEO warn threshold).
    iss_aging = dict(ISS_OMM, EPOCH=(at - timedelta(hours=80)).strftime("%Y-%m-%dT%H:%M:%S"))
    assert orbital_engine.assess_element_freshness(iss_aging, at_time=at).status == "aging"

    # 10-day-old LEO ISS is stale (>= 168h LEO stale threshold).
    iss_stale = dict(ISS_OMM, EPOCH=(at - timedelta(days=10)).strftime("%Y-%m-%dT%H:%M:%S"))
    stale_res = orbital_engine.assess_element_freshness(iss_stale, at_time=at)
    assert stale_res.status == "stale"
    assert stale_res.warning is not None


# ==========================================
# ORBIT PATH & GROUND TRACK
# ==========================================


def test_orbit_path_and_antimeridian_splitting(client):
    with patch.object(orbital_data.default_store, "fetch_gp_record", side_effect=_fake_fetch):
        res = client.get(
            "/satellites/25544/orbit",
            params={
                "start_time": "2026-12-17T18:00:00Z",
                "duration_minutes": 100,
                "include_past_minutes": 10,
                "step_seconds": 60,
            },
        )
        assert res.status_code == 200
        body = res.json()
        assert body["classification"] == "predicted_orbital_path"
        assert body["is_measured_telemetry"] is False
        assert body["point_count"] == 111
        assert body["segment_count"] == len(body["ground_track_segments"])
        assert any(not p["is_future"] for p in body["points"])
        assert any(p["is_future"] for p in body["points"])

        # No consecutive pair inside any single ground-track segment may jump > 180 deg longitude.
        for seg in body["ground_track_segments"]:
            for a, b in zip(seg, seg[1:]):
                assert abs(b[0] - a[0]) <= 180.0

        # Excessive sample count and duration -> 422
        assert (
            client.get(
                "/satellites/25544/orbit",
                params={"duration_minutes": 600, "step_seconds": 5},
            ).status_code
            == 422
        )
        assert (
            client.get(
                "/satellites/25544/orbit",
                params={"duration_minutes": 5000, "step_seconds": 600},
            ).status_code
            == 422
        )


# ==========================================
# GROUND-STATION PASS PREDICTIONS
# ==========================================


def test_leo_pass_prediction_refinement_and_assumptions(client):
    with patch.object(orbital_data.default_store, "fetch_gp_record", side_effect=_fake_fetch):
        res = client.get(
            "/satellites/25544/passes",
            params={
                "lat": 22.5726,
                "lon": 88.3639,
                "elevation_m": 10,
                "min_elevation_deg": 10,
                "days": 2,
                "max_passes": 5,
                "start_time": "2026-12-17T18:00:00Z",
            },
        )
        assert res.status_code == 200
        body = res.json()
        assert body["classification"] == "predicted_pass_schedule"
        assert body["is_measured_telemetry"] is False
        assert body["time_standard"] == "UTC"
        assert body["visibility_summary"] == "passes_found"
        assert body["returned_passes"] >= 1
        assert body["returned_passes"] <= 5
        assert body["assumptions"]["propagation_model"] == "SGP4"
        assert body["assumptions"]["optical_visibility_modeled"] is False
        assert body["assumptions"]["maneuvers_modeled"] is False
        assert "refraction not applied" in body["assumptions"]["elevation_type"].lower()

        for p in body["passes"]:
            aos_t = datetime.fromisoformat(p["aos"]["time_utc"])
            tca_t = datetime.fromisoformat(p["tca"]["time_utc"])
            los_t = datetime.fromisoformat(p["los"]["time_utc"])
            assert aos_t <= tca_t <= los_t
            assert p["tca"]["elevation_deg"] == p["max_elevation_deg"]
            assert p["max_elevation_deg"] >= 10.0
            if not p["in_progress_at_start"]:
                assert abs(p["aos"]["elevation_deg"] - 10.0) <= 0.5
            if not p["in_progress_at_end"]:
                assert abs(p["los"]["elevation_deg"] - 10.0) <= 0.5

    # Invalid observer inputs -> 422
    assert client.get("/satellites/25544/passes", params={"lat": 95, "lon": 0}).status_code == 422
    assert client.get("/satellites/25544/passes", params={"lat": 0, "lon": 185}).status_code == 422
    assert client.get("/satellites/25544/passes", params={"lat": 0, "lon": 0, "days": 30}).status_code == 422


def test_geo_pass_prediction_continuously_visible_and_hidden(client):
    with patch.object(orbital_data.default_store, "fetch_gp_record", side_effect=_fake_fetch):
        # Compute GOES-18's actual sub-satellite longitude from the snapshot.
        goes_pos = client.get(
            "/satellites/51850/position", params={"at": "2026-12-17T18:00:00Z"}
        ).json()
        sub_lon = goes_pos["longitude"]
        opp_lon = sub_lon - 180.0 if sub_lon >= 0 else sub_lon + 180.0

        vis = client.get(
            "/satellites/51850/passes",
            params={
                "lat": 0.0,
                "lon": sub_lon,
                "min_elevation_deg": 10.0,
                "days": 0.5,
                "start_time": "2026-12-17T18:00:00Z",
            },
        ).json()
        assert vis["visibility_summary"] == "continuously_visible"
        assert vis["returned_passes"] == 1
        assert vis["passes"][0]["in_progress_at_start"] is True
        assert vis["passes"][0]["in_progress_at_end"] is True
        assert vis["passes"][0]["max_elevation_deg"] > 80.0

        hidden = client.get(
            "/satellites/51850/passes",
            params={
                "lat": 0.0,
                "lon": opp_lon,
                "min_elevation_deg": 10.0,
                "days": 0.5,
                "start_time": "2026-12-17T18:00:00Z",
            },
        ).json()
        assert hidden["visibility_summary"] == "not_visible_in_window"
        assert hidden["passes"] == []


# ==========================================
# BATCH POSITIONS, CACHING & CONCURRENCY
# ==========================================


def test_batch_positions_partial_failure_and_validation(client):
    with patch.object(orbital_data.default_store, "fetch_gp_record", side_effect=_fake_fetch):
        res = client.get("/satellites/positions", params={"ids": "25544,20580,99999,25544"})
        assert res.status_code == 200
        body = res.json()
        assert body["requested_count"] == 3  # deduplicated
        assert body["returned_count"] == 2
        assert body["error_count"] == 1
        assert [p["norad_id"] for p in body["positions"]] == [25544, 20580]
        assert body["errors"][0]["norad_id"] == 99999
        assert body["errors"][0]["status_code"] == 404

    assert client.get("/satellites/positions", params={"ids": "25544,bad"}).status_code == 422
    too_many = ",".join(str(i) for i in range(1, 40))
    assert client.get("/satellites/positions", params={"ids": too_many}).status_code == 422


def test_legacy_and_multisat_iss_share_single_cache_entry(client):
    with patch.object(iss_data, "get_iss_data", return_value=dict(ISS_OMM)) as mock_iss:
        r1 = client.get("/satellite/iss")
        r2 = client.get("/satellites/25544/position")
        r3 = client.get("/satellites/25544/orbital-data")
    assert r1.status_code == r2.status_code == r3.status_code == 200
    assert mock_iss.call_count == 1


def test_per_norad_locking_deduplicates_same_id_and_parallelizes_different_ids():
    store = OrbitalDataStore(max_entries=16, max_concurrency=4)
    barrier = threading.Barrier(2, timeout=2.0)
    calls = {"25544": 0, "20580": 0}
    calls_lock = threading.Lock()

    def slow_fetcher(nid: int):
        with calls_lock:
            calls[str(nid)] += 1
        if nid in (25544, 20580):
            # If locks blocked across satellites, this barrier would raise BrokenBarrierError.
            barrier.wait()
        return dict(FIXTURES_BY_ID[nid])

    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [
            pool.submit(store.get_cached_record, 25544 if i < 4 else 20580, fetcher=slow_fetcher)
            for i in range(8)
        ]
        results = [f.result() for f in futures]

    assert len(results) == 8
    assert calls == {"25544": 1, "20580": 1}


def test_missing_gp_data_not_found_and_cooldown_and_mismatch(client, monkeypatch):
    # "No GP data found" text response -> 404 (and cached during cooldown)
    mock_resp = MagicMock()
    mock_resp.raise_for_status.return_value = None
    mock_resp.text = "No GP data found"
    monkeypatch.setattr(api, "settings", replace(api.settings, allow_unregistered_norad=True))

    with patch.object(orbital_data.default_store.session, "get", return_value=mock_resp) as mock_get:
        r1 = client.get("/satellites/987654/position")
        r2 = client.get("/satellites/987654/position")
    assert r1.status_code == 404
    assert r2.status_code == 404
    assert mock_get.call_count == 1

    # Mismatched NORAD_CAT_ID -> 502
    wrong_resp = MagicMock()
    wrong_resp.raise_for_status.return_value = None
    wrong_resp.text = ""
    wrong_resp.json.return_value = [dict(ISS_OMM)]
    with patch.object(orbital_data.default_store.session, "get", return_value=wrong_resp):
        mismatch = client.get("/satellites/20580/position")
    assert mismatch.status_code == 502


def test_propagation_error_returns_422(client):
    with patch.object(orbital_data.default_store, "fetch_gp_record", side_effect=_fake_fetch):
        with patch.object(
            orbital_engine,
            "propagate_itrs_offsets",
            return_value=(
                orbital_engine.np.array([6]),
                MagicMock(),
                orbital_engine.np.zeros((1, 3)),
                MagicMock(),
            ),
        ):
            res = client.get("/satellites/25544/position")
    assert res.status_code == 422
    assert "code 6" in res.json()["detail"].lower()


def test_cache_eviction_respects_max_entries_and_protects_iss():
    store = OrbitalDataStore(max_entries=2, max_concurrency=2)
    store.get_cached_record(25544, fetcher=_fake_fetch)
    store.get_cached_record(20580, fetcher=_fake_fetch)
    store.get_cached_record(51850, fetcher=_fake_fetch)

    assert store.get_status(25544)["populated"] is True
    assert store.get_status(51850)["populated"] is True
    assert store.get_status(20580)["populated"] is False


# ==========================================
# TRAIL STORAGE & RATE LIMITING
# ==========================================


def test_trail_store_deduplicates_bounds_and_returns_chronological(client, monkeypatch):
    store = TrailStore(
        db_path=":memory:",
        enabled=True,
        max_points_per_satellite=3,
        min_sample_interval_seconds=10.0,
    )
    base = datetime(2026, 12, 17, 18, 0, 0, tzinfo=timezone.utc)
    assert store.record_position(
        norad_id=25544, calculated_at_utc=base.isoformat(), latitude=1.0, longitude=2.0,
        altitude_km=420.0, speed_km_s=7.66, propagation_model="SGP4",
        element_epoch_utc=base.isoformat(), data_stale=False,
    ) is True
    # Too close (5s < 10s) -> skipped
    assert store.record_position(
        norad_id=25544, calculated_at_utc=(base + timedelta(seconds=5)).isoformat(),
        latitude=1.1, longitude=2.1, altitude_km=420.0, speed_km_s=7.66,
        propagation_model="SGP4", element_epoch_utc=base.isoformat(), data_stale=False,
    ) is False
    for k in (1, 2, 3):
        store.record_position(
            norad_id=25544, calculated_at_utc=(base + timedelta(seconds=15 * k)).isoformat(),
            latitude=1.0 + k, longitude=2.0 + k, altitude_km=420.0, speed_km_s=7.66,
            propagation_model="SGP4", element_epoch_utc=base.isoformat(), data_stale=False,
        )

    monkeypatch.setattr(api, "trail_store", store)
    res = client.get("/satellites/25544/trail").json()
    assert res["is_measured_telemetry"] is False
    assert res["classification"] == "historical_calculated_position"
    assert res["point_count"] == 3  # capped at max_points_per_satellite
    assert [p["latitude"] for p in res["points"]] == [2.0, 3.0, 4.0]
    store.close()


def test_rate_limiter_enforces_tiers_and_preserves_cors_on_429(client, monkeypatch):
    fake_clock = [100.0]
    limiter = SlidingWindowRateLimiter(
        enabled=True,
        default_limit=2,
        expensive_limit=1,
        window_seconds=60,
        clock=lambda: fake_clock[0],
    )
    monkeypatch.setattr(api.rate_limiter, "_clock", limiter._clock)
    monkeypatch.setattr(api.rate_limiter, "default_limit", 2)
    monkeypatch.setattr(api.rate_limiter, "expensive_limit", 1)
    monkeypatch.setattr(api.rate_limiter, "window_seconds", 60)
    api.rate_limiter.reset()

    headers = {"Origin": "http://localhost:5173"}
    assert client.get("/satellites/categories", headers=headers).status_code == 200
    assert client.get("/satellites/categories", headers=headers).status_code == 200
    blocked = client.get("/satellites/categories", headers=headers)
    assert blocked.status_code == 429
    assert blocked.headers.get("retry-after") is not None
    assert blocked.headers.get("x-ratelimit-remaining") == "0"
    assert blocked.headers.get("access-control-allow-origin") == "http://localhost:5173"

    # Advance past window -> allowed again
    fake_clock[0] = 161.0
    assert client.get("/satellites/categories", headers=headers).status_code == 200

    # Expensive tier is enforced independently (limit=1)
    with patch.object(orbital_data.default_store, "fetch_gp_record", side_effect=_fake_fetch):
        assert client.get("/satellites/25544/orbit", params={"duration_minutes": 10}).status_code == 200
        assert client.get("/satellites/25544/orbit", params={"duration_minutes": 10}).status_code == 429


def test_position_endpoint_skips_trail_for_historical_or_disabled_flag(client):
    with patch.object(orbital_data.default_store, "fetch_gp_record", side_effect=_fake_fetch):
        assert client.get(
            "/satellites/25544/position", params={"at": "2026-12-17T18:00:00Z"}
        ).status_code == 200
        assert client.get(
            "/satellites/25544/position", params={"record_trail": "false"}
        ).status_code == 200
        assert client.get("/satellites/25544/trail").json()["point_count"] == 0

        assert client.get("/satellites/25544/position").status_code == 200
        trail = client.get("/satellites/25544/trail").json()
        assert trail["point_count"] == 1
        assert trail["is_measured_telemetry"] is False


def test_disk_gp_cache_persists_across_store_restart(tmp_path):
    cache_file = tmp_path / "gp_cache.json"
    store1 = OrbitalDataStore(disk_cache_path=cache_file)
    rec1 = store1.get_cached_record(25544, fetcher=_fake_fetch)
    assert rec1.is_stale is False
    assert cache_file.is_file()

    # Fresh store instance reloads cached record without calling upstream fetcher.
    calls = 0

    def fail_if_called(_nid: int):
        nonlocal calls
        calls += 1
        raise AssertionError("Should have loaded from persistent disk cache")

    store2 = OrbitalDataStore(disk_cache_path=cache_file)
    rec2 = store2.get_cached_record(25544, fetcher=fail_if_called)
    assert calls == 0
    assert rec2.data["EPOCH"] == ISS_OMM["EPOCH"]
    assert rec2.is_stale is False


def test_global_outage_cooldown_prevents_hammering_multiple_satellites():
    store = OrbitalDataStore(max_entries=16, max_concurrency=2)
    fake_clock = [500.0]
    calls = 0

    def failing_upstream(_nid: int):
        nonlocal calls
        calls += 1
        raise orbital_data.UpstreamUnavailableError("timeout")

    with pytest.raises(orbital_data.UpstreamUnavailableError):
        store.get_cached_record(25544, fetcher=failing_upstream, failure_retry=30, clock=lambda: fake_clock[0])
    # Different NORAD ID during the global cooldown does not hit upstream again.
    with pytest.raises(orbital_data.UpstreamUnavailableError):
        store.get_cached_record(20580, fetcher=failing_upstream, failure_retry=30, clock=lambda: fake_clock[0])
    assert calls == 1

    # After cooldown expires, a fresh attempt is permitted.
    fake_clock[0] = 535.0
    rec = store.get_cached_record(20580, fetcher=_fake_fetch, failure_retry=30, clock=lambda: fake_clock[0])
    assert rec.norad_id == 20580


def test_production_config_disables_localhost_cors_and_trusts_proxy(monkeypatch):
    from backend import config

    monkeypatch.setenv("VOYAGER_ENV", "production")
    monkeypatch.delenv("VOYAGER_CORS_ORIGINS", raising=False)
    monkeypatch.delenv("VOYAGER_TRUST_PROXY_HEADERS", raising=False)
    prod = config.load_settings()
    assert prod.is_production is True
    assert prod.cors_origins == ()
    assert prod.trust_proxy_headers is True


def test_security_headers_and_hsts_on_https_proxy(client):
    res = client.get("/health", headers={"X-Forwarded-Proto": "https"})
    assert res.status_code == 200
    assert res.headers.get("x-content-type-options") == "nosniff"
    assert res.headers.get("x-frame-options") == "DENY"
    assert res.headers.get("referrer-policy") == "strict-origin-when-cross-origin"
    assert "geolocation=()" in (res.headers.get("permissions-policy") or "")
    assert "max-age=" in (res.headers.get("strict-transport-security") or "")
