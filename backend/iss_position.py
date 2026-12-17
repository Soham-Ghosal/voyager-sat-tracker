"""CLI helper to propagate and print the current ISS TEME position and velocity."""

from datetime import datetime, timezone
from pathlib import Path
import sys

from sgp4 import omm
from sgp4.api import SGP4_ERRORS, Satrec, jday

if __package__ in (None, ""):
    _repo_root = str(Path(__file__).resolve().parent.parent)
    if _repo_root not in sys.path:
        sys.path.insert(0, _repo_root)

from backend.iss_data import OrbitalDataError, get_cached_iss_data


def calculate_teme_position() -> tuple[str, datetime, int, tuple[float, ...], tuple[float, ...]]:
    """Fetch cached ISS GP data and return TEME position and velocity from SGP4."""
    iss_data = get_cached_iss_data()

    satellite = Satrec()
    omm.initialize(satellite, iss_data)

    now = datetime.now(timezone.utc)
    jd, fr = jday(
        now.year,
        now.month,
        now.day,
        now.hour,
        now.minute,
        now.second + now.microsecond / 1_000_000,
    )

    error, position, velocity = satellite.sgp4(jd, fr)
    return str(iss_data["OBJECT_NAME"]), now, error, position, velocity


def main() -> int:
    try:
        satellite_name, now, error, position, velocity = calculate_teme_position()
    except OrbitalDataError as exc:
        print(f"Error retrieving ISS orbital data: {exc}", file=sys.stderr)
        return 1

    print("Satellite :", satellite_name)
    print("Calculation Time :", now.isoformat())

    if error == 0:
        x, y, z = position
        print("\nPosition in TEME Coordinates :")
        print(f"X : {x:.3f} km")
        print(f"Y : {y:.3f} km")
        print(f"Z : {z:.3f} km")

        print("\nVelocity (TEME) :")
        print(f"X : {velocity[0]:.5f} km/s")
        print(f"Y : {velocity[1]:.5f} km/s")
        print(f"Z : {velocity[2]:.5f} km/s")

        print("\nStatus : Position calculated successfully.")
        return 0

    reason = SGP4_ERRORS.get(error, "Unknown SGP4 error")
    print(f"SGP4 Calculation Error ({error}): {reason}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
