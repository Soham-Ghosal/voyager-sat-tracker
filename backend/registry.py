"""Configurable, validated catalog registry of tracked satellites."""

from enum import Enum
import json
import logging
from pathlib import Path
import sys
from typing import Iterable

from pydantic import BaseModel, ConfigDict, Field, field_validator

if __package__ in (None, ""):
    _repo_root = str(Path(__file__).resolve().parent.parent)
    if _repo_root not in sys.path:
        sys.path.insert(0, _repo_root)

from backend.config import DEFAULT_CATALOG_PATH, settings

logger = logging.getLogger("voyager.registry")

MIN_NORAD_ID = 1
MAX_NORAD_ID = 999_999


class SatelliteCategory(str, Enum):
    SPACE_STATION = "space_station"
    SPACE_TELESCOPE = "space_telescope"
    WEATHER = "weather"
    EARTH_OBSERVATION = "earth_observation"
    COMMUNICATIONS = "communications"
    NAVIGATION = "navigation"


CATEGORY_METADATA: dict[SatelliteCategory, tuple[str, str]] = {
    SatelliteCategory.SPACE_STATION: (
        "Space Stations",
        "Crewed modular orbital laboratories in low Earth orbit.",
    ),
    SatelliteCategory.SPACE_TELESCOPE: (
        "Space Telescopes",
        "Orbital astronomical observatories operating above Earth's atmosphere.",
    ),
    SatelliteCategory.WEATHER: (
        "Weather Satellites",
        "Meteorological and environmental monitoring spacecraft in LEO and GEO.",
    ),
    SatelliteCategory.EARTH_OBSERVATION: (
        "Earth Observation",
        "Multispectral and remote-sensing missions monitoring Earth's surface.",
    ),
    SatelliteCategory.COMMUNICATIONS: (
        "Communications",
        "Orbital data-relay and global telecommunications satellites.",
    ),
    SatelliteCategory.NAVIGATION: (
        "Navigation",
        "Global navigation satellite systems (GNSS) providing positioning and timing.",
    ),
}


class TrackingStatus(str, Enum):
    ACTIVE = "active"
    DEGRADED = "degraded"
    INACTIVE = "inactive"
    RETIRED = "retired"


class SatelliteRecord(BaseModel):
    """Immutable metadata record for a verified satellite in the registry."""

    model_config = ConfigDict(frozen=True)

    name: str = Field(..., min_length=1, max_length=120)
    catalog_name: str | None = Field(default=None, max_length=120)
    short_name: str = Field(..., min_length=1, max_length=40)
    norad_id: int = Field(..., ge=MIN_NORAD_ID, le=MAX_NORAD_ID)
    cospar_id: str | None = Field(default=None, max_length=32)
    category: SatelliteCategory
    orbit_regime: str = Field(..., min_length=2, max_length=16)
    operator: str | None = Field(default=None, max_length=160)
    launch_date: str | None = Field(default=None, max_length=32)
    mission_description: str = Field(..., min_length=1, max_length=1000)
    orbital_data_source: str = Field(..., min_length=1, max_length=160)
    celestrak_group: str | None = Field(default=None, max_length=64)
    tracking_status: TrackingStatus = TrackingStatus.ACTIVE
    recommended_update_interval_seconds: int = Field(default=10, ge=1, le=3600)
    aliases: tuple[str, ...] = Field(default_factory=tuple)

    @field_validator("orbit_regime")
    @classmethod
    def _normalize_regime(cls, value: str) -> str:
        return value.strip().upper()

    @field_validator("name", "short_name", "mission_description", "orbital_data_source")
    @classmethod
    def _strip_required(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Field must not be blank.")
        return cleaned

    def search_rank(self, needle: str) -> int | None:
        """
        Return a relevance rank (lower is better) if needle matches, or None.
        0 = exact NORAD/short/name/catalog/alias/COSPAR match
        1 = partial match in name/catalog/short/alias/NORAD/COSPAR
        2 = partial match in operator/category/orbit_regime/mission_description
        """
        id_str = str(self.norad_id)
        primary = [
            id_str,
            self.name.lower(),
            (self.catalog_name or "").lower(),
            self.short_name.lower(),
            (self.cospar_id or "").lower(),
            *(alias.lower() for alias in self.aliases),
        ]
        if any(needle == text for text in primary if text):
            return 0
        if any(needle in text for text in primary if text):
            return 1
        secondary = [
            (self.operator or "").lower(),
            self.category.value.lower(),
            self.orbit_regime.lower(),
            self.mission_description.lower(),
        ]
        if any(needle in text for text in secondary if text):
            return 2
        return None


class SatelliteRegistry:
    """In-memory indexed satellite catalog loaded from a JSON configuration file."""

    def __init__(self, records: Iterable[SatelliteRecord]) -> None:
        by_id: dict[int, SatelliteRecord] = {}
        ordered: list[SatelliteRecord] = []
        for record in records:
            if record.norad_id in by_id:
                raise ValueError(f"Duplicate NORAD ID in satellite catalog: {record.norad_id}")
            by_id[record.norad_id] = record
            ordered.append(record)
        self._by_id = by_id
        self._ordered = tuple(ordered)

    @classmethod
    def from_file(cls, path: str | Path) -> "SatelliteRegistry":
        catalog_file = Path(path)
        if not catalog_file.is_file():
            raise FileNotFoundError(f"Satellite catalog file not found: {catalog_file}")
        raw = json.loads(catalog_file.read_text(encoding="utf-8"))
        if not isinstance(raw, list) or not raw:
            raise ValueError("Satellite catalog JSON must be a non-empty array of records.")
        records = [SatelliteRecord.model_validate(item) for item in raw]
        return cls(records)

    def __len__(self) -> int:
        return len(self._ordered)

    def list_all(self) -> list[SatelliteRecord]:
        return list(self._ordered)

    def get(self, norad_id: int) -> SatelliteRecord | None:
        return self._by_id.get(norad_id)

    def contains(self, norad_id: int) -> bool:
        return norad_id in self._by_id

    def categories(self) -> list[dict[str, object]]:
        counts = {category: 0 for category in SatelliteCategory}
        for record in self._ordered:
            counts[record.category] += 1
        return [
            {
                "id": category.value,
                "label": CATEGORY_METADATA[category][0],
                "description": CATEGORY_METADATA[category][1],
                "count": counts[category],
            }
            for category in SatelliteCategory
        ]

    def search(
        self,
        *,
        query: str | None = None,
        category: SatelliteCategory | None = None,
        status: TrackingStatus | None = None,
        orbit_regime: str | None = None,
        operator: str | None = None,
    ) -> list[SatelliteRecord]:
        needle = query.strip().lower() if query and query.strip() else None
        regime = orbit_regime.strip().upper() if orbit_regime and orbit_regime.strip() else None
        operator_needle = operator.strip().lower() if operator and operator.strip() else None

        ranked: list[tuple[int, int, SatelliteRecord]] = []
        for index, record in enumerate(self._ordered):
            if category is not None and record.category != category:
                continue
            if status is not None and record.tracking_status != status:
                continue
            if regime is not None and record.orbit_regime != regime:
                continue
            if operator_needle is not None and operator_needle not in (record.operator or "").lower():
                continue
            rank = 0
            if needle is not None:
                found_rank = record.search_rank(needle)
                if found_rank is None:
                    continue
                rank = found_rank
            ranked.append((rank, index, record))
        if needle is not None:
            ranked.sort(key=lambda item: (item[0], item[1]))
        return [item[2] for item in ranked]


def load_default_registry(path: str | None = None) -> SatelliteRegistry:
    """Load the configured satellite registry, falling back to the bundled catalog on path error."""
    target = path or settings.satellite_catalog_path
    try:
        registry = SatelliteRegistry.from_file(target)
        logger.info("Loaded %d verified satellites from %s.", len(registry), target)
        return registry
    except Exception as error:
        if Path(target).resolve() != Path(DEFAULT_CATALOG_PATH).resolve():
            logger.error(
                "Failed to load custom satellite catalog %s (%s); falling back to bundled catalog.",
                target,
                error,
            )
            return SatelliteRegistry.from_file(DEFAULT_CATALOG_PATH)
        raise


default_registry = load_default_registry()
