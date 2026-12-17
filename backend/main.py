"""Banner/entrypoint helper for running VOYAGER SAT TRACKER backend."""

import platform


def main() -> None:
    print("===================================")
    print("        VOYAGER SAT TRACKER        ")
    print("===================================")
    print("Mission : ISS Satellite Tracking")
    print("System  : Ready")
    print(f"Backend : Python {platform.python_version()}")
    print("Run API : uvicorn backend.api:app --host 127.0.0.1 --port 8000")
    print("===================================")


if __name__ == "__main__":
    main()
