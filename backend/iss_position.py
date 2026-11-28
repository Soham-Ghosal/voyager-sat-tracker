import requests
from datetime import datetime, timezone

from sgp4.api import Satrec, jday
from sgp4 import omm

# Step 1 : Retrieve ISS Orbital elements
url = "https://celestrak.org/NORAD/elements/gp.php?CATNR=25544&FORMAT=JSON"


response = requests.get(url, timeout=20)
response.raise_for_status()

iss_data = response.json()[0]

# Step 2 : Initialize the SGP$ Satellite model
satellite = Satrec()
omm.initialize(satellite, iss_data)

# Step 3 : Get the Current UTC time
now = datetime.now(timezone.utc)

# Step 4 : Convert date and time into Julian date
jd, fr = jday(
    now.year,
    now.month,
    now.day,
    now.hour,
    now.minute,
    now.second + now.microsecond / 1_000_000
)

# Step 5 : Calculate ISS position using SGP4
error, position, velocity = satellite.sgp4(jd, fr)
print("Satellite : ", iss_data["OBJECT_NAME"])
print("Calculation Time : ", now.isoformat())

if error == 0 :
    x, y, z = position 

    print("\nPosition in TEME Coordinates : ")
    print(f"X : {x:.3f} km")
    print(f"Y : {y:.3f} km")
    print(f"Z : {z:.3f} km")

    print("\nVelocity : ")
    print(f"X : {velocity[0]:.5f} km/s")
    print(f"Y : {velocity[1]:.5f} km/s")
    print(f"Z : {velocity[2]:.5f} km/s")

    print("\nStatus : Position Calculation Successfully !")
else :
    print("SGP4 Calculation Error : ", error)       