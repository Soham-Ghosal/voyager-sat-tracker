// Verified multi-satellite catalog registry for the Cloudflare Worker API.
// Mirrors backend/catalog.json and backend/registry.py 1:1.

export const MIN_NORAD_ID = 1;
export const MAX_NORAD_ID = 999_999;
export const ISS_NORAD_ID = 25544;

export const CATEGORY_METADATA = Object.freeze({
  space_station: {
    label: "Space Stations",
    description: "Crewed modular orbital laboratories in low Earth orbit."
  },
  space_telescope: {
    label: "Space Telescopes",
    description: "Orbital astronomical observatories operating above Earth's atmosphere."
  },
  weather: {
    label: "Weather Satellites",
    description: "Meteorological and environmental monitoring spacecraft in LEO and GEO."
  },
  earth_observation: {
    label: "Earth Observation",
    description: "Multispectral and remote-sensing missions monitoring Earth's surface."
  },
  communications: {
    label: "Communications",
    description: "Orbital data-relay and global telecommunications satellites."
  },
  navigation: {
    label: "Navigation",
    description: "Global navigation satellite systems (GNSS) providing positioning and timing."
  }
});

export const VALID_CATEGORIES = new Set(Object.keys(CATEGORY_METADATA));
export const VALID_STATUSES = new Set(["active", "degraded", "inactive", "retired"]);

export const CATALOG_RECORDS = Object.freeze([
  {
    name: "International Space Station",
    catalog_name: "ISS (ZARYA)",
    short_name: "ISS",
    norad_id: 25544,
    cospar_id: "1998-067A",
    category: "space_station",
    orbit_regime: "LEO",
    operator: "NASA, Roscosmos, ESA, JAXA, CSA",
    launch_date: "1998-11-20",
    mission_description:
      "Modular multinational orbital laboratory continuously inhabited in low Earth orbit for microgravity research, Earth observation, and technology demonstrations.",
    orbital_data_source: "CelesTrak GP (NORAD General Perturbations)",
    celestrak_group: "stations",
    tracking_status: "active",
    recommended_update_interval_seconds: 5,
    aliases: ["ZARYA", "ISS (ZARYA)", "International Space Station"]
  },
  {
    name: "Tiangong Space Station (Tianhe)",
    catalog_name: "CSS (TIANHE)",
    short_name: "CSS",
    norad_id: 48274,
    cospar_id: "2021-035A",
    category: "space_station",
    orbit_regime: "LEO",
    operator: "CMSA (China Manned Space Agency)",
    launch_date: "2021-04-29",
    mission_description:
      "Core habitat and propulsion module of China's modular Tiangong space station supporting long-duration crewed missions and orbital science.",
    orbital_data_source: "CelesTrak GP (NORAD General Perturbations)",
    celestrak_group: "stations",
    tracking_status: "active",
    recommended_update_interval_seconds: 5,
    aliases: ["Tiangong", "Tianhe", "CSS (TIANHE)"]
  },
  {
    name: "Hubble Space Telescope",
    catalog_name: "HST",
    short_name: "HST",
    norad_id: 20580,
    cospar_id: "1990-037B",
    category: "space_telescope",
    orbit_regime: "LEO",
    operator: "NASA, ESA",
    launch_date: "1990-04-24",
    mission_description:
      "2.4-meter optical, ultraviolet, and near-infrared space observatory conducting deep-space astrophysics from low Earth orbit.",
    orbital_data_source: "CelesTrak GP (NORAD General Perturbations)",
    celestrak_group: "science",
    tracking_status: "active",
    recommended_update_interval_seconds: 5,
    aliases: ["Hubble", "HST"]
  },
  {
    name: "Fermi Gamma-ray Space Telescope",
    catalog_name: "FGRST (GLAST)",
    short_name: "Fermi",
    norad_id: 33053,
    cospar_id: "2008-029A",
    category: "space_telescope",
    orbit_regime: "LEO",
    operator: "NASA (with international partners)",
    launch_date: "2008-06-11",
    mission_description:
      "High-energy gamma-ray astronomy observatory monitoring gamma-ray bursts, pulsars, active galactic nuclei, and cosmic-ray sources.",
    orbital_data_source: "CelesTrak GP (NORAD General Perturbations)",
    celestrak_group: "science",
    tracking_status: "active",
    recommended_update_interval_seconds: 5,
    aliases: ["Fermi", "GLAST", "FGRST"]
  },
  {
    name: "NOAA-21 (JPSS-2)",
    catalog_name: "NOAA 21 (JPSS-2)",
    short_name: "NOAA-21",
    norad_id: 54234,
    cospar_id: "2022-150A",
    category: "weather",
    orbit_regime: "LEO",
    operator: "NOAA, NASA",
    launch_date: "2022-11-10",
    mission_description:
      "Sun-synchronous polar-orbiting operational weather satellite in the Joint Polar Satellite System providing global atmospheric soundings and imagery for numerical weather prediction.",
    orbital_data_source: "CelesTrak GP (NORAD General Perturbations)",
    celestrak_group: "weather",
    tracking_status: "active",
    recommended_update_interval_seconds: 5,
    aliases: ["NOAA 21", "JPSS-2"]
  },
  {
    name: "GOES-18 (GOES-West)",
    catalog_name: "GOES 18",
    short_name: "GOES-18",
    norad_id: 51850,
    cospar_id: "2022-021A",
    category: "weather",
    orbit_regime: "GEO",
    operator: "NOAA, NASA",
    launch_date: "2022-03-01",
    mission_description:
      "Geostationary operational environmental satellite providing continuous weather imaging, lightning mapping, and space-weather monitoring over the western hemisphere and Pacific.",
    orbital_data_source: "CelesTrak GP (NORAD General Perturbations)",
    celestrak_group: "weather",
    tracking_status: "active",
    recommended_update_interval_seconds: 30,
    aliases: ["GOES 18", "GOES-T", "GOES-West"]
  },
  {
    name: "Landsat 9",
    catalog_name: "LANDSAT 9",
    short_name: "Landsat 9",
    norad_id: 49260,
    cospar_id: "2021-088A",
    category: "earth_observation",
    orbit_regime: "LEO",
    operator: "NASA, USGS",
    launch_date: "2021-09-27",
    mission_description:
      "Sun-synchronous Earth-imaging mission carrying optical and thermal infrared sensors for long-term monitoring of land use, forestry, water resources, and surface change.",
    orbital_data_source: "CelesTrak GP (NORAD General Perturbations)",
    celestrak_group: "resource",
    tracking_status: "active",
    recommended_update_interval_seconds: 5,
    aliases: ["Landsat-9", "LDCM-2"]
  },
  {
    name: "Sentinel-2B",
    catalog_name: "SENTINEL-2B",
    short_name: "S2B",
    norad_id: 42063,
    cospar_id: "2017-013A",
    category: "earth_observation",
    orbit_regime: "LEO",
    operator: "ESA (Copernicus / European Union)",
    launch_date: "2017-03-07",
    mission_description:
      "Wide-swath, high-resolution multispectral imaging satellite in the Copernicus programme supporting agriculture, coastal monitoring, land-cover mapping, and disaster response.",
    orbital_data_source: "CelesTrak GP (NORAD General Perturbations)",
    celestrak_group: "resource",
    tracking_status: "active",
    recommended_update_interval_seconds: 5,
    aliases: ["Sentinel 2B", "Copernicus Sentinel-2B", "S2B"]
  },
  {
    name: "TDRS-13 (TDRS-M)",
    catalog_name: "TDRS 13",
    short_name: "TDRS-13",
    norad_id: 42915,
    cospar_id: "2017-047A",
    category: "communications",
    orbit_regime: "GSO",
    operator: "NASA",
    launch_date: "2017-08-18",
    mission_description:
      "Geosynchronous Tracking and Data Relay Satellite forwarding communications and telemetry between ground stations and low-Earth-orbit spacecraft including the ISS and Hubble.",
    orbital_data_source: "CelesTrak GP (NORAD General Perturbations)",
    celestrak_group: "tdrss",
    tracking_status: "active",
    recommended_update_interval_seconds: 30,
    aliases: ["TDRS 13", "TDRS-M", "TDRSS"]
  },
  {
    name: "Iridium 180",
    catalog_name: "IRIDIUM 180",
    short_name: "IRIDIUM-180",
    norad_id: 43922,
    cospar_id: "2019-002A",
    category: "communications",
    orbit_regime: "LEO",
    operator: "Iridium Communications Inc.",
    launch_date: "2019-01-11",
    mission_description:
      "Second-generation Iridium NEXT polar-orbiting communications satellite providing global L-band voice, messaging, and narrowband data connectivity.",
    orbital_data_source: "CelesTrak GP (NORAD General Perturbations)",
    celestrak_group: "iridium-NEXT",
    tracking_status: "active",
    recommended_update_interval_seconds: 5,
    aliases: ["Iridium NEXT 180", "SV180"]
  },
  {
    name: "GPS III SV06 (NAVSTAR 82)",
    catalog_name: "NAVSTAR 82 (USA 343)",
    short_name: "GPS III-6",
    norad_id: 55268,
    cospar_id: "2023-009A",
    category: "navigation",
    orbit_regime: "MEO",
    operator: "United States Space Force",
    launch_date: "2023-01-18",
    mission_description:
      "Medium-Earth-orbit GPS Block III navigation satellite broadcasting positioning, navigation, and timing signals for global civil and military users.",
    orbital_data_source: "CelesTrak GP (NORAD General Perturbations)",
    celestrak_group: "gps-ops",
    tracking_status: "active",
    recommended_update_interval_seconds: 30,
    aliases: ["NAVSTAR 82", "USA 343", "GPS III SV06", "GPS"]
  },
  {
    name: "Galileo 27 (GSAT0223)",
    catalog_name: "GSAT0223 (GALILEO 27)",
    short_name: "Galileo-27",
    norad_id: 49809,
    cospar_id: "2021-116A",
    category: "navigation",
    orbit_regime: "MEO",
    operator: "EUSPA, European Union, ESA",
    launch_date: "2021-12-05",
    mission_description:
      "Medium-Earth-orbit European global navigation satellite providing positioning, timing, and search-and-rescue relay services within the Galileo constellation.",
    orbital_data_source: "CelesTrak GP (NORAD General Perturbations)",
    celestrak_group: "galileo",
    tracking_status: "active",
    recommended_update_interval_seconds: 30,
    aliases: ["GSAT0223", "Galileo 27", "Galileo"]
  }
]);

const BY_NORAD_ID = new Map(CATALOG_RECORDS.map((rec) => [rec.norad_id, rec]));

export function getSatelliteById(noradId) {
  return BY_NORAD_ID.get(noradId) || null;
}

export function serializeCatalogRecord(rec) {
  return {
    name: rec.name,
    catalog_name: rec.catalog_name,
    short_name: rec.short_name,
    norad_id: rec.norad_id,
    cospar_id: rec.cospar_id,
    category: rec.category,
    category_label: CATEGORY_METADATA[rec.category]?.label || "Satellite",
    orbit_regime: rec.orbit_regime,
    operator: rec.operator,
    launch_date: rec.launch_date,
    mission_description: rec.mission_description,
    orbital_data_source: rec.orbital_data_source,
    celestrak_group: rec.celestrak_group,
    tracking_status: rec.tracking_status,
    recommended_update_interval_seconds: rec.recommended_update_interval_seconds,
    aliases: [...rec.aliases],
    registered: true
  };
}

export function getCategories() {
  const counts = new Map();
  for (const rec of CATALOG_RECORDS) {
    counts.set(rec.category, (counts.get(rec.category) || 0) + 1);
  }
  return Object.entries(CATEGORY_METADATA).map(([id, meta]) => ({
    id,
    label: meta.label,
    description: meta.description,
    count: counts.get(id) || 0
  }));
}

function searchRank(rec, needle) {
  const primary = [
    String(rec.norad_id),
    rec.name,
    rec.catalog_name || "",
    rec.short_name,
    rec.cospar_id || "",
    ...rec.aliases
  ].map((v) => v.toLowerCase());

  if (primary.some((v) => v === needle)) return 0;
  if (primary.some((v) => v.includes(needle))) return 1;

  const secondary = [
    rec.operator || "",
    rec.category,
    CATEGORY_METADATA[rec.category]?.label || "",
    rec.orbit_regime,
    rec.mission_description
  ].map((v) => v.toLowerCase());

  return secondary.some((v) => v.includes(needle)) ? 2 : null;
}

export function searchSatellites({
  query = "",
  category = "",
  status = "",
  orbitRegime = "",
  operator = ""
} = {}) {
  const needle = String(query || "").trim().toLowerCase();
  const cat = String(category || "").trim().toLowerCase();
  const stat = String(status || "").trim().toLowerCase();
  const regime = String(orbitRegime || "").trim().toUpperCase();
  const op = String(operator || "").trim().toLowerCase();

  const ranked = [];
  for (let i = 0; i < CATALOG_RECORDS.length; i += 1) {
    const rec = CATALOG_RECORDS[i];
    if (cat && rec.category !== cat) continue;
    if (stat && rec.tracking_status !== stat) continue;
    if (regime && rec.orbit_regime !== regime) continue;
    if (op && !(rec.operator || "").toLowerCase().includes(op)) continue;

    if (!needle) {
      ranked.push({ rank: 0, index: i, rec });
      continue;
    }
    const rank = searchRank(rec, needle);
    if (rank !== null) ranked.push({ rank, index: i, rec });
  }

  if (needle) {
    ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  }
  return ranked.map((item) => item.rec);
}
