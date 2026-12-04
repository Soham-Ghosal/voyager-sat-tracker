import time
import requests


def get_iss_data():
    """
    Retrieve the latest available ISS orbital data from CelesTrak.
    Returns the first satellite record as a Python dictionary.
    """

    url = "https://celestrak.org/NORAD/elements/gp.php?CATNR=25544&FORMAT=JSON"

    try:
        response = requests.get(url, timeout=20)
        response.raise_for_status()

        data = response.json()

        if not data:
            raise ValueError("CelesTrak returned empty satellite data.")

        return data[0]

    except requests.RequestException as error:
        raise RuntimeError(
            f"Unable to retrieve ISS data from CelesTrak: {error}"
        ) from error

# Cache configuration
CACHE_DURATION = 600  # 10 minutes

_cached_iss_data = None
_cache_timestamp = 0


def get_cached_iss_data():

    global _cached_iss_data, _cache_timestamp

    current_time = time.time()

    # Return cached data if still valid
    if (
        _cached_iss_data is not None
        and current_time - _cache_timestamp < CACHE_DURATION
    ):
        return _cached_iss_data

    # Fetch fresh data
    data = get_iss_data()

    _cached_iss_data = data
    _cache_timestamp = current_time

    return data