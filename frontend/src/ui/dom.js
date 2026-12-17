// Cached DOM element lookup and safe mutation helpers.
// Every ID referenced here maps 1:1 to frontend/index.html.

const $ = (id) => document.getElementById(id);

export function queryDom() {
  return {
    app: $("app"),
    btnNavDirectory: $("btn-nav-directory"),
    btnNavTelemetry: $("btn-nav-telemetry"),
    targetPillDot: $("target-pill-dot"),
    targetPillName: $("target-pill-name"),
    targetPillId: $("target-pill-id"),
    apiBeaconDot: $("api-beacon-dot"),
    apiBeaconLabel: $("api-beacon-label"),
    utcDate: $("utc-date"),
    utcClock: $("utc-clock"),
    btnSettings: $("btn-settings"),

    cesiumContainer: $("cesiumContainer"),
    globeLoading: $("globe-loading"),
    globeLoadingText: $("globe-loading-text"),
    globeNotice: $("globe-notice"),
    globeError: $("globe-error"),

    btnTrack: $("btn-track"),
    btnTrackLabel: $("btn-track-label"),
    btnOrbit: $("btn-orbit"),
    btnTrail: $("btn-trail"),
    btnGround: $("btn-ground"),
    btnReset: $("btn-reset"),
    btnFullscreen: $("btn-fullscreen"),
    iconFsEnter: $("icon-fs-enter"),
    iconFsExit: $("icon-fs-exit"),

    tabTelemetry: $("tab-telemetry"),
    tabMission: $("tab-mission"),
    tabDirectory: $("tab-directory"),
    workspace: $("workspace"),
    railLeft: $("rail-left"),
    railRight: $("rail-right"),

    sectionDirectory: $("section-directory"),
    dirCount: $("dir-count"),
    dirVisibilityControls: $("dir-visibility-controls"),
    btnVisFleet: $("btn-vis-fleet"),
    btnVisLabels: $("btn-vis-labels"),
    dirSearch: $("dir-search"),
    dirSearchClear: $("dir-search-clear"),
    dirCategories: $("dir-categories"),
    dirList: $("dir-list"),

    sectionMission: $("section-mission"),
    missionCatDot: $("mission-cat-dot"),
    missionCategory: $("mission-category"),
    missionName: $("mission-name"),
    missionCatalogName: $("mission-catalog-name"),
    missionStatus: $("mission-status"),
    missionStatusText: $("mission-status-text"),
    missionDescription: $("mission-description"),
    missionNorad: $("mission-norad"),
    missionCospar: $("mission-cospar"),
    missionOrbit: $("mission-orbit"),
    missionLaunch: $("mission-launch"),
    missionOperator: $("mission-operator"),
    missionSource: $("mission-source"),

    telStatus: $("tel-status"),
    telStatusText: $("tel-status-text"),
    telAltitude: $("tel-altitude"),
    telSpeed: $("tel-speed"),
    telAltitudeGauge: $("tel-altitude-gauge"),
    telLatitude: $("tel-latitude"),
    telLongitude: $("tel-longitude"),
    sectionGroundPlot: $("section-ground-plot"),
    telTrackCaption: $("tel-track-caption"),
    telGroundPlot: $("tel-ground-plot"),
    telPerigee: $("tel-perigee"),
    telApogee: $("tel-apogee"),
    telInclination: $("tel-inclination"),
    telPeriod: $("tel-period"),
    telEccentricity: $("tel-eccentricity"),
    telRaan: $("tel-raan"),
    telMeanAnomaly: $("tel-mean-anomaly"),
    telMeanMotion: $("tel-mean-motion"),
    telFreshness: $("tel-freshness"),
    telEpoch: $("tel-epoch"),
    telCalculated: $("tel-calculated"),
    telCache: $("tel-cache"),
    telMessage: $("tel-message"),
    btnRetry: $("btn-retry"),

    settingsPopover: $("settings-popover"),
    btnSettingsClose: $("btn-settings-close"),
    swLighting: $("sw-lighting"),
    swFleet: $("sw-fleet"),
    swLabels: $("sw-labels"),
    swAutorefresh: $("sw-autorefresh"),
    setCadence: $("set-cadence"),
    setApiMode: $("set-api-mode"),
    setApiUrl: $("set-api-url"),
    btnReconnect: $("btn-reconnect"),

    footerModel: $("footer-model"),
    footerFleet: $("footer-fleet"),
    footerImageryLink: $("footer-imagery-link"),

    imageryButtons: [...document.querySelectorAll("[data-imagery-mode]")]
  };
}

export function setText(el, value, fallback = "---") {
  if (!el) return;
  el.textContent = value === null || value === undefined || value === "" ? fallback : String(value);
}

export function setToggle(el, active, ariaAttr = "aria-pressed") {
  if (!el) return;
  const val = String(Boolean(active));
  el.dataset.active = val;
  if (ariaAttr) el.setAttribute(ariaAttr, val);
}

export function hasAnyKey(changedKeys, watchList) {
  for (const key of watchList) {
    if (changedKeys.includes(key)) return true;
  }
  return false;
}
