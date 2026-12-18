// CesiumJS satellite entity marker & label manager.

import * as Cesium from "cesium";
import { getCameraProfileForRegime, getCategoryStyle } from "../config.js";
import { getSelectedReticleIcon } from "../visuals/reticles.js";

const FONT_SELECTED = '600 12px "Space Grotesk", "Segoe UI", system-ui, sans-serif';
const FONT_FLEET = '500 10.5px "Space Grotesk", "Segoe UI", system-ui, sans-serif';

export function parseEntityNoradId(entity) {
  const id = typeof entity?.id === "string" ? entity.id : "";
  if (!id.startsWith("voyager-sat-")) return null;
  const num = Number.parseInt(id.slice("voyager-sat-".length), 10);
  return Number.isFinite(num) ? num : null;
}

export function createMarkerManager(viewer) {
  const entities = new Map();
  let selectedNoradId = null;
  let selectedRegime = "LEO";
  let showLabels = true;
  let showAll = true;

  function applyStyle(rec, isSelected) {
    const color = Cesium.Color.fromCssColorString(rec.color);
    const { entity } = rec;
    entity.show = isSelected || showAll;

    if (entity.billboard) {
      entity.billboard.show = isSelected;
      if (isSelected) entity.billboard.image = getSelectedReticleIcon(rec.color);
    }
    if (entity.point) {
      entity.point.show = !isSelected;
      entity.point.color = color;
    }
    if (entity.label) {
      entity.label.show = isSelected || (showLabels && showAll);
      entity.label.font = isSelected ? FONT_SELECTED : FONT_FLEET;
      entity.label.fillColor = Cesium.Color.fromCssColorString(isSelected ? "#EDF2FC" : "#CBD5E8");
      entity.label.showBackground = isSelected;
      entity.label.pixelOffset = new Cesium.Cartesian2(0, isSelected ? -20 : -11);
      entity.label.disableDepthTestDistance = isSelected ? Number.POSITIVE_INFINITY : 0;
    }
    if (isSelected) {
      const profile = getCameraProfileForRegime(rec.orbitRegime || selectedRegime, rec.altitudeKm);
      rec.viewFromProp.setValue(new Cesium.Cartesian3(...profile.trackOffset));
    }
  }

  function setSelected(noradId, orbitRegime = "LEO") {
    selectedNoradId = noradId;
    selectedRegime = orbitRegime || "LEO";
    for (const [id, rec] of entities.entries()) {
      applyStyle(rec, id === noradId);
    }
    return entities.get(noradId)?.entity || null;
  }

  function upsert({ noradId, label, category = "", orbitRegime = "", cartesian, altitudeKm }) {
    const colorHex = getCategoryStyle(category).color;
    const isSelected = noradId === selectedNoradId;
    let rec = entities.get(noradId);

    if (!rec) {
      const positionProp = new Cesium.ConstantPositionProperty(cartesian);
      const profile = getCameraProfileForRegime(orbitRegime || selectedRegime, altitudeKm);
      const viewFromProp = new Cesium.ConstantProperty(new Cesium.Cartesian3(...profile.trackOffset));
      const entity = viewer.entities.add({
        id: `voyager-sat-${noradId}`,
        name: label,
        position: positionProp,
        viewFrom: viewFromProp,
        billboard: {
          image: getSelectedReticleIcon(colorHex),
          width: 30,
          height: 30,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          show: isSelected
        },
        point: {
          pixelSize: 7,
          color: Cesium.Color.fromCssColorString(colorHex),
          outlineColor: Cesium.Color.fromCssColorString("#02050B"),
          outlineWidth: 1.5,
          disableDepthTestDistance: 0,
          show: !isSelected
        },
        label: {
          text: label,
          font: FONT_FLEET,
          fillColor: Cesium.Color.fromCssColorString("#CBD5E8"),
          outlineColor: Cesium.Color.fromCssColorString("#02050B"),
          outlineWidth: 3.2,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          backgroundColor: Cesium.Color.fromCssColorString("rgba(2, 5, 11, 0.86)"),
          backgroundPadding: new Cesium.Cartesian2(6, 3),
          verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
          pixelOffset: new Cesium.Cartesian2(0, -11),
          show: isSelected || (showLabels && showAll)
        }
      });
      rec = { entity, positionProp, viewFromProp, category, orbitRegime, altitudeKm, label, color: colorHex };
      entities.set(noradId, rec);
      applyStyle(rec, isSelected);
      return rec;
    }

    rec.positionProp.setValue(cartesian);
    rec.altitudeKm = altitudeKm;
    if (orbitRegime) rec.orbitRegime = orbitRegime;
    if (category && category !== rec.category) {
      rec.category = category;
      rec.color = colorHex;
      applyStyle(rec, isSelected);
    }
    if (label && rec.label !== label) {
      rec.label = label;
      rec.entity.name = label;
      if (rec.entity.label) rec.entity.label.text = label;
    }
    return rec;
  }

  function setLabelsVisible(visible) {
    showLabels = Boolean(visible);
    for (const [id, rec] of entities.entries()) {
      if (rec.entity.label) {
        rec.entity.label.show = id === selectedNoradId || (showLabels && showAll);
      }
    }
  }

  function setAllVisible(visible) {
    showAll = Boolean(visible);
    for (const [id, rec] of entities.entries()) {
      applyStyle(rec, id === selectedNoradId);
    }
  }

  function getSelectedRecord() {
    return selectedNoradId !== null ? entities.get(selectedNoradId) || null : null;
  }

  function refreshSelectedViewFrom() {
    const rec = getSelectedRecord();
    if (rec) applyStyle(rec, true);
    return rec?.entity || null;
  }

  return {
    setSelected,
    upsert,
    setLabelsVisible,
    setAllVisible,
    getSelectedRecord,
    refreshSelectedViewFrom,
    hasSelected: () => getSelectedRecord() !== null,
    clear: () => entities.clear()
  };
}
