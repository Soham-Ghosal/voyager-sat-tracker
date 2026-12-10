
import * as Cesium from "cesium";
import "cesium/Build/Cesium/Widgets/widgets.css";
import "./style.css";

// ==========================================
// VOYAGER SAT TRACKER — FRONTEND APPLICATION
// Stitch dashboard + CesiumJS + FastAPI
// ==========================================

const API_BASE_URL = "http://127.0.0.1:8000";
const POSITION_REFRESH_MS = 5000;
const HEALTH_REFRESH_MS = 15000;
const MAX_TRAIL_POINTS = 120;

const getElement = (id) => document.getElementById(id);

const ui = {
    backendStatusDot: getElement("backend-status-dot"),
    backendStatusLabel: getElement("backend-status-label"),
    utcClock: getElement("utc-clock"),
    missionStatus: getElement("mission-status-label"),
    noradId: getElement("norad-id"),
    orbitClass: getElement("orbit-class"),
    operatorName: getElement("operator-name"),
    launchDate: getElement("launch-date"),
    objectId: getElement("object-id"),
    altitude: getElement("altitude-value"),
    latitude: getElement("latitude-value"),
    longitude: getElement("longitude-value"),
    inclination: getElement("inclination-value"),
    period: getElement("period-value"),
    eccentricity: getElement("eccentricity-value"),
    raan: getElement("raan-value"),
    meanAnomaly: getElement("mean-anomaly-value"),
    calculationTime: getElement("calc-timestamp"),
    trackingMessage: getElement("tracking-message"),
    orbitalEpoch: getElement("tle-epoch"),
    trackButton: getElement("btn-track-iss"),
    trackButtonLabel: getElement("track-button-label"),
    trailButton: getElement("btn-orbit-trail"),
    resetButton: getElement("btn-reset-view"),
    globeError: getElement("globe-error")
};

function setText(element, value, fallback = "---") {
    if (element) {
        element.textContent = value === null || value === undefined || value === ""
            ? fallback
            : String(value);
    }
}

function parseNumber(value) {
    const number = typeof value === "number" ? value : Number.parseFloat(value);
    return Number.isFinite(number) ? number : null;
}

function formatDegrees(value, positiveDirection, negativeDirection) {
    const number = parseNumber(value);
    if (number === null) return "---";

    const direction = number < 0 ? negativeDirection : positiveDirection;
    return `${Math.abs(number).toFixed(4)}° ${direction}`;
}

function formatEpoch(value) {
    if (!value) return "---";

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);

    return `${date.toISOString().replace("T", " ").slice(0, 19)} UTC`;
}

function setBackendStatus(state, message) {
    const colors = {
        online: "#34D399",
        connecting: "#FBBF24",
        offline: "#F87171"
    };
    const color = colors[state] || colors.connecting;

    if (ui.backendStatusDot) {
        ui.backendStatusDot.style.backgroundColor = color;
        ui.backendStatusDot.style.boxShadow = `0 0 9px ${color}`;
    }

    if (ui.backendStatusLabel) {
        ui.backendStatusLabel.textContent = message;
        ui.backendStatusLabel.style.color = color;
    }
}

// ==========================================
// UTC CLOCK
// ==========================================

function updateUTCClock() {
    if (!ui.utcClock) return;

    const now = new Date();
    ui.utcClock.textContent = now.toISOString().slice(11, 19);
    ui.utcClock.dateTime = now.toISOString();
}

updateUTCClock();
setInterval(updateUTCClock, 1000);

// ==========================================
// CESIUM VIEWER INITIALIZATION
// ==========================================

let viewer;
let issEntity = null;
let issTrailEntity = null;
let isTrackingISS = false;
let isTrailVisible = true;
let isPositionRequestRunning = false;

const issTrailPositions = [];

function showGlobeError(message) {
    if (!ui.globeError) return;
    ui.globeError.hidden = false;
    ui.globeError.textContent = message;
}

function hideGlobeError() {
    if (ui.globeError) ui.globeError.hidden = true;
}

function initializeCesium() {
    const container = getElement("cesiumContainer");
    if (!container) {
        throw new Error('The Cesium container "cesiumContainer" was not found in index.html.');
    }

    viewer = new Cesium.Viewer("cesiumContainer", {
        baseLayer: false,
        terrainProvider: new Cesium.EllipsoidTerrainProvider(),
        animation: false,
        timeline: false,
        geocoder: false,
        homeButton: false,
        sceneModePicker: false,
        navigationHelpButton: false,
        baseLayerPicker: false,
        fullscreenButton: false,
        infoBox: false,
        selectionIndicator: false,
        scene3DOnly: true,
        shouldAnimate: false
    });

    const imageryProvider = new Cesium.UrlTemplateImageryProvider({
        url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
        credit: "© OpenStreetMap contributors"
    });

    viewer.imageryLayers.addImageryProvider(imageryProvider);
    viewer.scene.globe.enableLighting = true;
    viewer.scene.backgroundColor = Cesium.Color.BLACK;
    viewer.scene.globe.showGroundAtmosphere = true;
    viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString("#091323");

    viewer.camera.flyTo({
        destination: Cesium.Cartesian3.fromDegrees(0, 0, 20000000),
        duration: 2.5
    });

    // Keep the Cesium canvas correctly sized when the dashboard changes size.
    if (typeof ResizeObserver !== "undefined") {
        const resizeObserver = new ResizeObserver(() => viewer?.resize());
        resizeObserver.observe(container);
    }

    console.info("VOYAGER: Cesium viewer initialized.");
}

try {
    initializeCesium();
} catch (error) {
    console.error("VOYAGER: Cesium initialization failed.", error);
    showGlobeError("The 3D globe could not be initialized. Check the browser console.");
}

// ==========================================
// API HELPERS
// ==========================================

async function fetchJSON(endpoint) {
    const response = await fetch(`${API_BASE_URL}${endpoint}`);

    if (!response.ok) {
        let detail = `HTTP ${response.status}`;
        try {
            const errorBody = await response.json();
            if (errorBody?.detail) detail = errorBody.detail;
        } catch {
            // Keep the HTTP status message when the response is not JSON.
        }
        throw new Error(detail);
    }

    return response.json();
}

// ==========================================
// BACKEND HEALTH
// ==========================================

async function checkBackendHealth() {
    try {
        const health = await fetchJSON("/health");
        const healthy = health.status?.toLowerCase() === "healthy";
        setBackendStatus(healthy ? "online" : "connecting", healthy ? "API ONLINE" : "API CHECK");
        return healthy;
    } catch (error) {
        setBackendStatus("offline", "API OFFLINE");
        console.error("VOYAGER: Backend health check failed.", error.message);
        return false;
    }
}

// ==========================================
// MISSION METADATA
// ==========================================

async function loadMissionMetadata() {
    try {
        const data = await fetchJSON("/satellite/iss/metadata");

        setText(ui.noradId, data.norad_id);
        setText(ui.orbitClass, data.orbit_type?.replace(/\s*\([^)]*\)/, ""));
        setText(ui.operatorName, data.operator);
        setText(ui.launchDate, data.launch_date
            ? new Date(`${data.launch_date}T00:00:00Z`).toLocaleDateString("en-GB", {
                day: "2-digit", month: "short", year: "numeric", timeZone: "UTC"
            }).toUpperCase()
            : "---");
        setText(ui.objectId, data.cospar_id);

        if (ui.missionStatus && data.status) {
            const statusText = data.status.toUpperCase();
            ui.missionStatus.lastChild.textContent = ` ${statusText}`;
        }

        console.info("VOYAGER: ISS mission metadata loaded.");
    } catch (error) {
        console.error("VOYAGER: Could not load mission metadata.", error.message);
        setText(ui.trackingMessage, "Mission metadata is temporarily unavailable.");
    }
}

// ==========================================
// ORBITAL ELEMENTS
// ==========================================

async function loadOrbitalData() {
    try {
        const data = await fetchJSON("/satellite/iss/orbital-data");

        const inclination = parseNumber(data.inclination);
        const meanMotion = parseNumber(data.mean_motion);
        const eccentricity = parseNumber(data.eccentricity);
        const raan = parseNumber(data.raan);
        const meanAnomaly = parseNumber(data.mean_anomaly);

        setText(ui.inclination, inclination === null ? null : `${inclination.toFixed(2)}°`);
        setText(ui.period, meanMotion && meanMotion > 0
            ? `${(1440 / meanMotion).toFixed(2)} min`
            : null);
        setText(ui.eccentricity, eccentricity === null ? null : eccentricity.toFixed(6));
        setText(ui.raan, raan === null ? null : `${raan.toFixed(2)}°`);
        setText(ui.meanAnomaly, meanAnomaly === null ? null : `${meanAnomaly.toFixed(2)}°`);
        setText(ui.orbitalEpoch, formatEpoch(data.epoch));

        console.info("VOYAGER: ISS orbital elements loaded.");
    } catch (error) {
        console.error("VOYAGER: Could not load orbital elements.", error.message);
    }
}

// ==========================================
// ISS MARKER AND RECENT MOVEMENT TRAIL
// ==========================================

function updateISSMarker(position, satelliteName) {
    if (!viewer) return;

    if (!issEntity) {
        issEntity = viewer.entities.add({
            name: satelliteName || "ISS (ZARYA)",
            position,
            point: {
                pixelSize: 12,
                color: Cesium.Color.LIME,
                outlineColor: Cesium.Color.BLACK,
                outlineWidth: 2,
                disableDepthTestDistance: Number.POSITIVE_INFINITY
            },
            label: {
                text: "ISS (ZARYA)",
                font: "14px sans-serif",
                fillColor: Cesium.Color.WHITE,
                outlineColor: Cesium.Color.BLACK,
                outlineWidth: 2,
                style: Cesium.LabelStyle.FILL_AND_OUTLINE,
                verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
                pixelOffset: new Cesium.Cartesian2(0, -14),
                disableDepthTestDistance: Number.POSITIVE_INFINITY
            }
        });
    } else {
        issEntity.position = position;
    }
}

function updateISSTrail(position) {
    if (!viewer) return;

    issTrailPositions.push(position);
    if (issTrailPositions.length > MAX_TRAIL_POINTS) {
        issTrailPositions.shift();
    }

    if (issTrailPositions.length < 2) return;

    if (!issTrailEntity) {
        issTrailEntity = viewer.entities.add({
            name: "ISS Recent Movement Trail",
            show: isTrailVisible,
            polyline: {
                positions: issTrailPositions.slice(),
                width: 2.5,
                material: new Cesium.PolylineGlowMaterialProperty({
                    glowPower: 0.12,
                    color: Cesium.Color.CYAN
                }),
                clampToGround: false
            }
        });
    } else {
        issTrailEntity.polyline.positions = issTrailPositions.slice();
        issTrailEntity.show = isTrailVisible;
    }
}

function updatePositionReadout(data) {
    const altitude = parseNumber(data.altitude_km);
    const latitude = parseNumber(data.latitude);
    const longitude = parseNumber(data.longitude);

    setText(ui.altitude, altitude === null ? null : altitude.toFixed(1));
    setText(ui.latitude, formatDegrees(latitude, "N", "S"));
    setText(ui.longitude, formatDegrees(longitude, "E", "W"));
    setText(ui.calculationTime, formatEpoch(data.time_utc));
    setText(ui.trackingMessage, "Position calculated from the latest available CelesTrak GP orbital elements.");
}

async function updateISSPosition() {
    if (!viewer || isPositionRequestRunning) return;
    isPositionRequestRunning = true;

    try {
        const data = await fetchJSON("/satellite/iss");
        const latitude = parseNumber(data.latitude);
        const longitude = parseNumber(data.longitude);
        const altitudeKm = parseNumber(data.altitude_km);

        if (latitude === null || longitude === null || altitudeKm === null) {
            throw new Error("The ISS position response contains missing or invalid coordinates.");
        }

        const position = Cesium.Cartesian3.fromDegrees(
            longitude,
            latitude,
            altitudeKm * 1000
        );

        updateISSMarker(position, data.satellite);
        updateISSTrail(position);
        updatePositionReadout(data);
        hideGlobeError();

        console.info("VOYAGER: ISS position updated.", {
            latitude,
            longitude,
            altitude_km: altitudeKm,
            time_utc: data.time_utc
        });
    } catch (error) {
        console.error("VOYAGER: ISS position update failed.", error.message);
        setText(ui.trackingMessage, "Position update failed. Showing the last successfully calculated position, if available.");
    } finally {
        isPositionRequestRunning = false;
    }
}

// ==========================================
// DASHBOARD CONTROLS
// ==========================================

function setTrackingButtonState(active) {
    isTrackingISS = active;
    if (!ui.trackButton) return;

    ui.trackButton.setAttribute("aria-pressed", String(active));
    setText(ui.trackButtonLabel, active ? "STOP TRACKING" : "TRACK ISS");
    ui.trackButton.style.backgroundColor = active ? "rgba(138, 235, 255, 0.22)" : "";
    ui.trackButton.style.borderColor = active ? "rgba(138, 235, 255, 0.8)" : "";
}

function toggleTracking() {
    if (!viewer || !issEntity) {
        setText(ui.trackingMessage, "Waiting for the first valid ISS position before tracking can start.");
        return;
    }

    if (isTrackingISS) {
        viewer.trackedEntity = undefined;
        setTrackingButtonState(false);
    } else {
        viewer.trackedEntity = issEntity;
        setTrackingButtonState(true);
    }
}

function toggleTrail() {
    isTrailVisible = !isTrailVisible;

    if (issTrailEntity) {
        issTrailEntity.show = isTrailVisible;
    }

    if (ui.trailButton) {
        ui.trailButton.setAttribute("aria-pressed", String(isTrailVisible));
        ui.trailButton.style.borderColor = isTrailVisible
            ? "rgba(138, 235, 255, 0.45)"
            : "rgba(38, 48, 66, 0.8)";
        ui.trailButton.style.color = isTrailVisible ? "#8AEBFF" : "#9BA6B8";
    }
}

function resetGlobeView() {
    if (!viewer) return;

    viewer.trackedEntity = undefined;
    setTrackingButtonState(false);

    viewer.camera.flyTo({
        destination: Cesium.Cartesian3.fromDegrees(0, 0, 20000000),
        duration: 2
    });
}

ui.trackButton?.addEventListener("click", toggleTracking);
ui.trailButton?.addEventListener("click", toggleTrail);
ui.resetButton?.addEventListener("click", resetGlobeView);

// ==========================================
// APPLICATION STARTUP
// ==========================================

async function startVoyager() {
    setBackendStatus("connecting", "CONNECTING");

    await checkBackendHealth();
    await Promise.allSettled([
        loadMissionMetadata(),
        loadOrbitalData(),
        updateISSPosition()
    ]);

    // Refresh position separately from slower-changing metadata/orbital elements.
    setInterval(updateISSPosition, POSITION_REFRESH_MS);
    setInterval(checkBackendHealth, HEALTH_REFRESH_MS);

    console.info("VOYAGER SAT TRACKER: dashboard initialized.");
}

startVoyager();
