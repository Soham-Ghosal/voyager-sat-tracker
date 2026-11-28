import requests

url = "https://celestrak.org/NORAD/elements/gp.php?CATNR=25544&FORMAT=JSON"

response = requests.get(url, timeout=20)

if response.status_code == 200 :
    data = response.json()

    iss = data[0]

    print("===== VOYAGER SAT TRACKER =====")
    print("Satellite   : ", iss["OBJECT_NAME"])
    print("NORAD ID    : ", iss["NORAD_CAT_ID"])
    print("Epoch       : ", iss["EPOCH"])
    print("Inclination : ", iss["INCLINATION"])
    print("Ecentricity : ", iss["ECCENTRICITY"])
    print("Mean Motion : ", iss["MEAN_MOTION"])
else :   
    print("Failed to retrieve Satellite data ")
    print("HTTP Status : ", response.status_code) 


print("\n===== COMPLETE ISS DATA =====")

for key, value in iss.items() :
    print(f"{key} : {value}")
    