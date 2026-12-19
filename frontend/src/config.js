// Centralized frontend configuration, visual palette, and verified imagery definitions.

import { DEFAULT_API_BASE_URL, normalizeApiBaseUrl, parsePositiveInt } from "./telemetry.js";

const RETIRED_RAILWAY_API_RE = /^https?:\/\/voyager-api-production\.up\.railway\.app(?:\/.*)?$/i;

function isLocalHostname(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

export function loadConfig(
  env = (typeof import.meta !== "undefined" && import.meta.env) || {},
  locationObj = typeof window !== "undefined" ? window.location : null
) {
  const isProdBuild = Boolean(env.PROD);
  const hostname = locationObj?.hostname || "";
  const protocol = locationObj?.protocol || "";
  const rawExplicitUrl = normalizeApiBaseUrl(env.VITE_API_BASE_URL, "");
  const explicitUrl = RETIRED_RAILWAY_API_RE.test(rawExplicitUrl) ? "" : rawExplicitUrl;

  // Allow localhost fallback only during local development or local vite preview.
  // On deployed public hosts, default to the built-in same-origin Cloudflare Worker
  // API ("/api") when VITE_API_BASE_URL is omitted—never contact visitor 127.0.0.1.
  const allowLocalFallback = !isProdBuild || isLocalHostname(hostname);
  const apiBaseUrl = explicitUrl || (allowLocalFallback ? DEFAULT_API_BASE_URL : "/api");
  const isMixedContent = Boolean(
    apiBaseUrl && protocol === "https:" && apiBaseUrl.startsWith("http://") && !isLocalHostname(hostname)
  );

  return Object.freeze({
    isProduction: isProdBuild,
    apiBaseUrl,
    isApiConfigured: Boolean(apiBaseUrl),
    isMixedContent,
    defaultPositionRefreshMs: parsePositiveInt(env.VITE_POSITION_REFRESH_MS, 5000, 1000),
    fleetRefreshMs: parsePositiveInt(env.VITE_FLEET_REFRESH_MS, 15000, 5000),
    healthRefreshMs: parsePositiveInt(env.VITE_HEALTH_REFRESH_MS, 20000, 5000),
    orbitalRefreshMs: parsePositiveInt(env.VITE_ORBITAL_REFRESH_MS, 600_000, 30_000),
    orbitPathRefreshMs: parsePositiveInt(env.VITE_ORBIT_PATH_REFRESH_MS, 180_000, 30_000),
    requestTimeoutMs: parsePositiveInt(env.VITE_REQUEST_TIMEOUT_MS, 12000, 1000),
    defaultNoradId: 25544,
    maxTrailPoints: 180
  });
}

export const CATEGORY_STYLES = Object.freeze({
  space_station: { label: "Stations", shortLabel: "Station", color: "#6CE5FF" },
  space_telescope: { label: "Telescopes", shortLabel: "Telescope", color: "#9E8CFC" },
  weather: { label: "Weather", shortLabel: "Weather", color: "#58B8FF" },
  earth_observation: { label: "Earth Obs", shortLabel: "Earth Obs", color: "#2EE59D" },
  communications: { label: "Comms", shortLabel: "Comms", color: "#6E85FF" },
  navigation: { label: "Nav", shortLabel: "Navigation", color: "#F5B74F" }
});

export const DEFAULT_CATEGORY_STYLE = Object.freeze({
  label: "Other",
  shortLabel: "Satellite",
  color: "#94A3C7"
});

export function getCategoryStyle(categoryId) {
  return CATEGORY_STYLES[categoryId] || DEFAULT_CATEGORY_STYLE;
}

/**
 * Returns ordered NASA GIBS date tokens targeting the most recent completed UTC
 * mosaic (accounting for ~3–5 h LANCE processing latency), with older-day and
 * "default" fallbacks if a date tile is unavailable.
 */
export function getCompleteGibsDateCandidates(now = new Date()) {
  const baseMs = now instanceof Date && !Number.isNaN(now.getTime()) ? now.getTime() : Date.now();
  const formatUtcDay = (offsetHours) =>
    new Date(baseMs - offsetHours * 3_600_000).toISOString().slice(0, 10);
  const first = formatUtcDay(30);
  const second = formatUtcDay(54);
  return first === second ? [first, "default"] : [first, second, "default"];
}

export const IMAGERY_MODES = Object.freeze([
  {
    id: "orbital",
    label: "Orbital",
    tooltip: "NASA Blue Marble (day) + VIIRS Black Marble city lights (night)",
    attributionText: "NASA GIBS (Blue Marble & VIIRS)",
    attributionUrl: "https://earthdata.nasa.gov/eosdis/science-system-description/eosdis-components/gibs",
    dayUrl:
      "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_ShadedRelief_Bathymetry/default/default/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpg",
    dayMaxLevel: 8,
    useNightLights: true,
    enableLighting: true
  },
  {
    id: "clouds",
    label: "True Color",
    tooltip: "Latest complete daily NASA/NOAA-20 VIIRS true-color clouds over Blue Marble + night lights",
    attributionText: "NASA GIBS (VIIRS NOAA-20 True Color & City Lights)",
    attributionUrl: "https://earthdata.nasa.gov/eosdis/science-system-description/eosdis-components/gibs",
    dayUrl:
      "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_NOAA20_CorrectedReflectance_TrueColor/default/{time}/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg",
    dayMaxLevel: 9,
    useCompleteDailyDate: true,
    underlayModeId: "orbital",
    transparentBlackThreshold: 0.02,
    useNightLights: true,
    enableLighting: true
  },
  {
    id: "map",
    label: "Map",
    tooltip: "OpenStreetMap reference map",
    attributionText: "© OpenStreetMap contributors",
    attributionUrl: "https://www.openstreetmap.org/copyright",
    dayUrl: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    dayMaxLevel: 16,
    useNightLights: false,
    enableLighting: false
  }
]);

export const NIGHT_LIGHTS_URL =
  "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_CityLights_2012/default/default/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpg";
export const NIGHT_LIGHTS_MAX_LEVEL = 8;

export function getImageryMode(modeId) {
  return IMAGERY_MODES.find((mode) => mode.id === modeId) || IMAGERY_MODES[0];
}

export function getCameraProfileForRegime(orbitRegime, altitudeKm = null) {
  const regime = String(orbitRegime || "").toUpperCase();
  if (regime === "GEO" || regime === "GSO" || (altitudeKm !== null && altitudeKm > 28_000)) {
    return {
      flyHeightMeters: 78_000_000,
      trackOffset: [0, -24_000_000, 32_000_000],
      maxZoomMeters: 160_000_000
    };
  }
  if (regime === "MEO" || (altitudeKm !== null && altitudeKm > 3000)) {
    return {
      flyHeightMeters: 48_000_000,
      trackOffset: [0, -16_000_000, 22_000_000],
      maxZoomMeters: 140_000_000
    };
  }
  if (regime === "HEO") {
    return {
      flyHeightMeters: 62_000_000,
      trackOffset: [0, -20_000_000, 26_000_000],
      maxZoomMeters: 160_000_000
    };
  }
  return {
    flyHeightMeters: 11_500_000,
    trackOffset: [0, -4_200_000, 6_400_000],
    maxZoomMeters: 120_000_000
  };
}
