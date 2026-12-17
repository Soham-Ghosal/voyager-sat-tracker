"""Lightweight SQLite persistence for recent calculated (propagated) satellite trails."""

from datetime import datetime, timezone
import logging
from pathlib import Path
import sqlite3
import sys
import threading
import time
from typing import Any

if __package__ in (None, ""):
    _repo_root = str(Path(__file__).resolve().parent.parent)
    if _repo_root not in sys.path:
        sys.path.insert(0, _repo_root)

from backend.config import settings

logger = logging.getLogger("voyager.trail_store")

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS position_trails (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    norad_id INTEGER NOT NULL,
    calculated_at_utc TEXT NOT NULL,
    calculated_at_epoch REAL NOT NULL,
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    altitude_km REAL NOT NULL,
    speed_km_s REAL,
    propagation_model TEXT NOT NULL,
    element_epoch_utc TEXT NOT NULL,
    data_stale INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_position_trails_norad_epoch
    ON position_trails (norad_id, calculated_at_epoch DESC);
"""


class TrailStore:
    """
    Bounded SQLite store for historical calculated positions.
    Persists recent propagated ground-track points across restarts and client reloads
    while deduplicating dense samples and pruning old rows automatically.
    """

    def __init__(
        self,
        *,
        db_path: str | None = None,
        enabled: bool | None = None,
        max_points_per_satellite: int | None = None,
        min_sample_interval_seconds: float | None = None,
        retention_hours: float | None = None,
    ) -> None:
        self.db_path = db_path or settings.trail_db_path
        self.enabled = settings.trail_storage_enabled if enabled is None else enabled
        self.max_points = (
            settings.trail_max_points_per_satellite
            if max_points_per_satellite is None
            else max_points_per_satellite
        )
        self.min_interval = (
            settings.trail_min_sample_interval_seconds
            if min_sample_interval_seconds is None
            else min_sample_interval_seconds
        )
        self.retention_seconds = (
            (settings.trail_retention_hours if retention_hours is None else retention_hours)
            * 3600.0
        )
        self._lock = threading.Lock()
        self._conn: sqlite3.Connection | None = None
        self._initialized = False

    def _ensure_connection(self) -> sqlite3.Connection | None:
        if not self.enabled:
            return None
        if self._conn is not None:
            return self._conn
        try:
            if self.db_path != ":memory:":
                Path(self.db_path).parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(self.db_path, check_same_thread=False, timeout=5.0)
            conn.row_factory = sqlite3.Row
            if self.db_path != ":memory:":
                conn.execute("PRAGMA journal_mode=WAL;")
                conn.execute("PRAGMA synchronous=NORMAL;")
            conn.executescript(_SCHEMA_SQL)
            conn.commit()
            self._conn = conn
            self._initialized = True
            return conn
        except sqlite3.Error as error:
            logger.warning("Disabling trail persistence due to SQLite error (%s): %s", self.db_path, error)
            self.enabled = False
            return None

    def record_position(
        self,
        *,
        norad_id: int,
        calculated_at_utc: str,
        latitude: float,
        longitude: float,
        altitude_km: float,
        speed_km_s: float | None,
        propagation_model: str,
        element_epoch_utc: str,
        data_stale: bool,
    ) -> bool:
        """
        Store a calculated position sample if it satisfies the minimum sample interval.
        Returns True if inserted, False if skipped or persistence is disabled/unavailable.
        """
        if not self.enabled:
            return False

        try:
            epoch_sec = datetime.fromisoformat(calculated_at_utc).astimezone(timezone.utc).timestamp()
        except ValueError:
            epoch_sec = time.time()

        with self._lock:
            conn = self._ensure_connection()
            if conn is None:
                return False
            try:
                if self.min_interval > 0:
                    row = conn.execute(
                        "SELECT calculated_at_epoch FROM position_trails "
                        "WHERE norad_id = ? ORDER BY calculated_at_epoch DESC LIMIT 1",
                        (norad_id,),
                    ).fetchone()
                    if row is not None and abs(epoch_sec - float(row["calculated_at_epoch"])) < self.min_interval:
                        return False

                conn.execute(
                    "INSERT INTO position_trails ("
                    "norad_id, calculated_at_utc, calculated_at_epoch, latitude, longitude, "
                    "altitude_km, speed_km_s, propagation_model, element_epoch_utc, data_stale"
                    ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        int(norad_id),
                        calculated_at_utc,
                        epoch_sec,
                        float(latitude),
                        float(longitude),
                        float(altitude_km),
                        float(speed_km_s) if speed_km_s is not None else None,
                        propagation_model,
                        element_epoch_utc,
                        1 if data_stale else 0,
                    ),
                )

                cutoff = epoch_sec - self.retention_seconds
                conn.execute(
                    "DELETE FROM position_trails WHERE norad_id = ? AND calculated_at_epoch < ?",
                    (norad_id, cutoff),
                )
                conn.execute(
                    "DELETE FROM position_trails WHERE norad_id = ? AND id NOT IN ("
                    "SELECT id FROM position_trails WHERE norad_id = ? "
                    "ORDER BY calculated_at_epoch DESC LIMIT ?)",
                    (norad_id, norad_id, self.max_points),
                )
                conn.commit()
                return True
            except sqlite3.Error as error:
                logger.warning("Failed to write trail sample for NORAD %d: %s", norad_id, error)
                return False

    def get_trail(
        self,
        norad_id: int,
        *,
        limit: int = 120,
        since_minutes: float | None = None,
    ) -> list[dict[str, Any]]:
        """Return stored calculated positions in chronological (oldest-first) order."""
        if not self.enabled:
            return []

        capped_limit = max(1, min(int(limit), self.max_points))
        with self._lock:
            conn = self._ensure_connection()
            if conn is None:
                return []
            try:
                if since_minutes is not None:
                    cutoff = time.time() - float(since_minutes) * 60.0
                    rows = conn.execute(
                        "SELECT calculated_at_utc, latitude, longitude, altitude_km, speed_km_s, "
                        "propagation_model, element_epoch_utc, data_stale "
                        "FROM position_trails "
                        "WHERE norad_id = ? AND calculated_at_epoch >= ? "
                        "ORDER BY calculated_at_epoch DESC LIMIT ?",
                        (norad_id, cutoff, capped_limit),
                    ).fetchall()
                else:
                    rows = conn.execute(
                        "SELECT calculated_at_utc, latitude, longitude, altitude_km, speed_km_s, "
                        "propagation_model, element_epoch_utc, data_stale "
                        "FROM position_trails "
                        "WHERE norad_id = ? "
                        "ORDER BY calculated_at_epoch DESC LIMIT ?",
                        (norad_id, capped_limit),
                    ).fetchall()
            except sqlite3.Error as error:
                logger.warning("Failed to read trail for NORAD %d: %s", norad_id, error)
                return []

        return [
            {
                "time_utc": row["calculated_at_utc"],
                "latitude": round(float(row["latitude"]), 6),
                "longitude": round(float(row["longitude"]), 6),
                "altitude_km": round(float(row["altitude_km"]), 3),
                "speed_km_s": round(float(row["speed_km_s"]), 4)
                if row["speed_km_s"] is not None
                else None,
                "propagation_model": row["propagation_model"],
                "element_epoch_utc": row["element_epoch_utc"],
                "data_stale": bool(row["data_stale"]),
            }
            for row in reversed(rows)
        ]

    def clear(self, norad_id: int | None = None) -> None:
        """Delete stored trail samples (primarily for tests)."""
        with self._lock:
            if self._conn is None:
                return
            try:
                if norad_id is None:
                    self._conn.execute("DELETE FROM position_trails")
                else:
                    self._conn.execute("DELETE FROM position_trails WHERE norad_id = ?", (norad_id,))
                self._conn.commit()
            except sqlite3.Error:
                pass

    def close(self) -> None:
        """Close the SQLite connection."""
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                except sqlite3.Error:
                    pass
                self._conn = None


default_trail_store = TrailStore()
