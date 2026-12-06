import * as Cesium from "cesium";
import "cesium/Build/Cesium/Widgets/widgets.css";
import "./style.css";

// Initialize the Cesium Viewer
const viewer = new Cesium.Viewer("cesiumContainer", {
    baseLayer: false,

    terrainProvider: new Cesium.EllipsoidTerrainProvider(),

    animation: false,
    timeline: false,
    geocoder: false,
    homeButton: true,
    sceneModePicker: false,
    navigationHelpButton: false,
    baseLayerPicker: false,
    fullscreenButton: true,
    infoBox: false,
    selectionIndicator: false
});

// Add Earth imagery from OpenStreetMap
const imageryProvider = new Cesium.UrlTemplateImageryProvider({
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    credit: "© OpenStreetMap contributors"
});

viewer.imageryLayers.addImageryProvider(imageryProvider);

// Enable Earth lighting
viewer.scene.globe.enableLighting = true;

// Set the background
viewer.scene.backgroundColor = Cesium.Color.BLACK;

// Set initial camera position
viewer.camera.flyTo({
    destination: Cesium.Cartesian3.fromDegrees(
        0,
        0,
        20000000
    ),
    duration: 3
});

console.log("VOYAGER SAT TRACKER: Cesium initialized!");

async function testBackendConnection() {
    try {
        const response = await fetch("http://127.0.0.1:8000/health");

        if (!response.ok) {
            throw new Error(`HTTP Error: ${response.status}`);
        }

        const data = await response.json();

        console.log("VOYAGER BACKEND CONNECTED:", data);

    } catch (error) {
        console.error("BACKEND CONNECTION FAILED:", error);
    }
}

testBackendConnection();


// ==========================================
// VOYAGER: INTERNATIONAL SPACE STATION TRACKING
// ==========================================

let issEntity = null;

// ISS movement trail
let issTrailEntity = null;

const issTrailPositions = [];
const MAX_TRAIL_POINTS = 120;

async function updateISSPosition() {
    try {
        const response = await fetch(
            "http://127.0.0.1:8000/satellite/iss"
        );

        if (!response.ok) {
            throw new Error(`HTTP Error: ${response.status}`);
        }

        const data = await response.json();

        // Convert altitude from kilometres to metres
        const altitudeInMeters = data.altitude_km * 1000;

        // Convert geographic coordinates into Cesium position
        const issPosition = Cesium.Cartesian3.fromDegrees(
            data.longitude,
            data.latitude,
            altitudeInMeters
        );

        // Store the latest ISS position
issTrailPositions.push(issPosition);

// Keep only the latest 120 positions
if (issTrailPositions.length > MAX_TRAIL_POINTS) {
    issTrailPositions.shift();
}

        // Create the ISS marker once; update it afterwards
        if (issEntity === null) {
            issEntity = viewer.entities.add({
                name: data.satellite,

                position: issPosition,

                point: {
                    pixelSize: 12,
                    color: Cesium.Color.LIME,
                    outlineColor: Cesium.Color.BLACK,
                    outlineWidth: 2
                },

                label: {
                    text: "ISS (ZARYA)",
                    font: "14px sans-serif",
                    fillColor: Cesium.Color.WHITE,
                    outlineColor: Cesium.Color.BLACK,
                    outlineWidth: 2,
                    style: Cesium.LabelStyle.FILL_AND_OUTLINE,
                    verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
                    pixelOffset: new Cesium.Cartesian2(0, -14)
                }
            });
        } else {
            issEntity.position = issPosition;
        }

        // Create or update the ISS movement trail
if (issTrailPositions.length >= 2) {

    if (issTrailEntity === null) {

        issTrailEntity = viewer.entities.add({
            name: "ISS Recent Movement Trail",

            polyline: {
                positions: issTrailPositions.slice(),
                width: 3,
                material: Cesium.Color.CYAN,
                clampToGround: false
            }
        });

    } else {

        issTrailEntity.polyline.positions =
            issTrailPositions.slice();

    }
}

        console.log("VOYAGER ISS POSITION UPDATED:", {
            latitude: data.latitude,
            longitude: data.longitude,
            altitude_km: data.altitude_km,
            time_utc: data.time_utc
        });

    } catch (error) {
        console.error("ISS TRACKING ERROR:", error);
    }
}

// Initial position update
updateISSPosition();

// Refresh the calculated position every 5 seconds
setInterval(updateISSPosition, 5000);
