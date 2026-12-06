
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
import numpy as np

from backend.iss_location import get_iss_position
from backend.iss_data import get_iss_data


# Create the Voyager API Application
app = FastAPI(
    title="VOYAGER SAT TRACKER",
    description="Satellite tracking and orbital data API",
    version="1.0.0"
)

# Allow requests from the Vite frontend
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173"
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"]
)


def make_json_safe(data):
    """Convert NumPy values into JSON-compatible values."""

    if isinstance(data, dict):
        return {
            key: make_json_safe(value)
            for key, value in data.items()
        }

    if isinstance(data, (list, tuple)):
        return [make_json_safe(value) for value in data]

    if isinstance(data, np.ndarray):
        return data.tolist()

    if isinstance(data, np.generic):
        return data.item()

    return data


# Root Endpoint
@app.get("/")
def home():
    return {
        "project": "VOYAGER SAT TRACKER",
        "description": "ISS Satellite tracking",
        "status": "Online"
    }


# Health Check Endpoint
@app.get("/health")
def health_check():
    return {
        "status": "Healthy",
        "backend": "FastAPI",
        "server": "Uvicorn"
    }


# ISS Position Endpoint
@app.get("/satellite/iss")
def iss_tracking():
    try:
        iss_data = get_iss_position()
        return make_json_safe(iss_data)

    except Exception as error:
        raise HTTPException(
            status_code=502,
            detail=f"ISS Position Calculation Failed: {str(error)}"
        )


# Satellite Metadata Endpoint
@app.get("/satellite/iss/metadata")
def iss_metadata():
    return {
        "name": "International Space Station",
        "short_name": "ISS",
        "norad_id": 25544,
        "cospar_id": "1998-067A",
        "orbit_type": "Low Earth Orbit (LEO)",
        "launch_date": "1998-11-20",
        "launch_vehicle": "Space Shuttle Endeavour (STS-88)",
        "launch_site": "Kennedy Space Center, Florida, USA",
        "operator": "NASA, Roscosmos",
        "tracking_source": "CelesTrak",
        "position_method": "SGP4 Orbital Propagation",
        "coordinate_system": "ITRS (Earth-Centered, Earth-Fixed)",
        "status": "Active"
    }


# Satellite Orbital Data Endpoint
@app.get("/satellite/iss/orbital-data")
def iss_orbital_data():
    try:
        data = get_iss_data()

        return {
            "satellite": data["OBJECT_NAME"],
            "norad_id": data["NORAD_CAT_ID"],
            "object_id": data["OBJECT_ID"],
            "epoch": data["EPOCH"],
            "inclination": data["INCLINATION"],
            "eccentricity": data["ECCENTRICITY"],
            "mean_motion": data["MEAN_MOTION"],
            "raan": data["RA_OF_ASC_NODE"],
            "argument_of_pericenter": data["ARG_OF_PERICENTER"],
            "mean_anomaly": data["MEAN_ANOMALY"]
        }

    except Exception as error:
        raise HTTPException(
            status_code=502,
            detail=f"Unable to retrieve ISS orbital data: {str(error)}"
        )
