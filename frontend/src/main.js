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