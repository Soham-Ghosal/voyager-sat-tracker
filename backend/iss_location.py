import requests 
from datetime import datetime, timezone
from backend.iss_data import get_cached_iss_data


from sgp4.api import Satrec, jday
from sgp4 import omm

from astropy.time import Time
from astropy import units as u
from astropy.coordinates import(
    TEME, 
    ITRS, 
    CartesianRepresentation
)    

def get_iss_position() :

   # Step 1 : Retrieve ISS Orbital data
   iss_data = get_cached_iss_data()

   # Step 2 : Initialize the SGP4 Satellite model
   satellite = Satrec()
   omm.initialize(satellite, iss_data)

   # Step 3 : Get the Current UTC time
   now = datetime.now(timezone.utc)
   observation_time = Time(now)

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

   if error != 0 :
      raise RuntimeError(f"SGP4 Error Code : {error}")

   # Step 6 : Create TEME coordianets using astropy
   x, y, z = position

   teme_position = TEME (
      CartesianRepresentation(
        x * u.km,
        y * u.km,
        z * u.km
      ),
    obstime = observation_time 
   ) 

   # Step 7 : Transfrom TEME into Earth-Fixed ITRS coordinates
   itrs_position = teme_position.transform_to(
      ITRS(obstime=observation_time)
   )  

   # Step 8 : Convert to Geographic coordinates (latitude, longitude, altitude)
   location = itrs_position.earth_location
   longitude, latitude,  altitude = location.to_geodetic()

   # Step 9 : Return Structured result
   return {
      "satellite"   : iss_data["OBJECT_NAME"],
      "norad_id"    : 25544,
      "time_utc"    : now.isoformat(),
      "latitude"    : latitude.to_value(u.deg),
      "longitude"   : longitude.to_value(u.deg),
      "altitude_km" : altitude.to_value(u.km),
      "velocity"    : list(velocity)
   }