// Selected spacecraft mission dossier and header target pill view.

import { getCategoryStyle } from "../config.js";
import { formatLaunchDate } from "../telemetry.js";
import { hasAnyKey, setText } from "./dom.js";

const WATCH_KEYS = ["catalog", "selectedNoradId", "propagationModel", "catalogLoading"];

export function createMissionView(els, store) {
  function render() {
    const s = store.get();
    const sat = s.catalog.find((item) => item.norad_id === s.selectedNoradId) || null;
    const style = getCategoryStyle(sat?.category);

    if (els.targetPillDot) els.targetPillDot.style.backgroundColor = style.color;
    setText(els.targetPillName, sat?.catalog_name || sat?.name || `NORAD ${s.selectedNoradId}`);
    setText(els.targetPillId, String(s.selectedNoradId));

    if (els.missionCatDot) els.missionCatDot.style.backgroundColor = style.color;

    if (!sat) {
      setText(els.missionCategory, "SPACECRAFT");
      setText(els.missionName, s.catalogLoading ? "Awaiting catalog…" : "Select a satellite");
      setText(els.missionCatalogName, "---");
      setText(
        els.missionDescription,
        s.catalogLoading
          ? "Connecting to retrieve verified satellite metadata."
          : "Choose a spacecraft from the directory above."
      );
      setText(els.missionNorad, s.selectedNoradId);
      setText(els.missionCospar, "---");
      setText(els.missionOrbit, "---");
      setText(els.missionLaunch, "---");
      setText(els.missionOperator, "---");
      setText(els.missionSource, "CelesTrak GP");
      setText(els.missionStatusText, "---");
      if (els.missionStatus) els.missionStatus.dataset.tone = "warn";
      return;
    }

    setText(els.missionCategory, (sat.category_label || style.shortLabel).toUpperCase());
    setText(els.missionName, sat.name);
    setText(els.missionCatalogName, sat.catalog_name || sat.short_name);
    setText(els.missionDescription, sat.mission_description);
    setText(els.missionNorad, sat.norad_id);
    setText(els.missionCospar, sat.cospar_id || "---");

    const modelSuffix = s.propagationModel ? ` · ${s.propagationModel}` : "";
    setText(els.missionOrbit, `${sat.orbit_regime || "---"}${modelSuffix}`);
    if (els.missionOrbit) els.missionOrbit.style.color = style.color;
    setText(els.missionLaunch, formatLaunchDate(sat.launch_date));
    setText(els.missionOperator, sat.operator || "Unverified");
    setText(els.missionSource, sat.orbital_data_source || "CelesTrak GP");

    const status = String(sat.tracking_status || "active").toUpperCase();
    setText(els.missionStatusText, status);
    if (els.missionStatus) {
      els.missionStatus.dataset.tone = status === "ACTIVE" ? "nominal" : "warn";
    }
  }

  const unsubscribe = store.subscribe((_s, _prev, keys) => {
    if (hasAnyKey(keys, WATCH_KEYS)) render();
  });

  render();
  return { destroy: unsubscribe };
}
