import requests 
from datetime import datetime, timezone


from sgp4.api import Satrec, jday
from sgp4 import omm

from astropy.time import Time
from astropy import units as u
from astropy.coordinates import TEME, ITRS, CartesianRepresentation


# Step 1 : Retrieve ISS Orbital data
ur1 = "https://celestrak.org/NORAD/elements/gp.php?CATNR=25544&FORMAT=JSON" 
response = requests.get(ur1, timeout = 20)
response.raise_for_status()

iss_data = response.json()[0]

# Step 2 : Initialize the SGP4 Satellite model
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

if error == 0 :

# Step 6 : Create TEME coordianets using astropy
   x, y, z = position

   teme_position = TEME (
      CartesianRepresentation(
        x * u.km,
        y * u.km,
        z * u.km
      ),
    obstime = Time(now)  
   ) 

# Step 7 : Transfrom TEME into Earth-Fixed ITRS coordinates
   itrs_position = teme_position.transform_to(
      ITRS(obstime=Time(now))
   )  

# Step 8 : Convert to Geographic coordinates (latitude, longitude, altitude)
   location = itrs_position.earth_location
   latitude, longitude, altitude = location.to_geodetic()

# Step 9 : Display the results
   print("\n===== VOYAGER EARTH POSITION =====")
   print("Satellite : ", iss_data["OBJECT_NAME"])
   print("Time UTC  : ", now.isoformat())

   print(f"Lattitude : {latitude.to_value(u.deg):.6f}°")
   print(f"Longitude : {longitude.to_value(u.deg):.6f}°")
   print(f"Altitude  : {altitude.to_value(u.km):.2f} km")
      
   print("\nStatus  : Earth Coordinates Transformation Successful !")
else :
   print("SGP4 Error : Earth Coordination Transformation Failed", error)

