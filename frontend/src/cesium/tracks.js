// CesiumJS primitive manager for predicted 3D orbital trajectories, independent
// recent movement trails, surface ground tracks, and vertical nadir drop-lines.

import * as Cesium from "cesium";
import { isDuplicateSample, parseUtcDate, shouldResetTrail } from "../telemetry.js";

const GROUND_TRACK_ALTITUDE_METERS = 1500;
const TRAIL_GAP_MS = 120_000;
const TRAIL_GAP_METERS = 1_500_000;

export function createTrackManager(scene, { maxTrailPoints = 180, accentColor = "#6CE5FF" } = {}) {
  const orbitCollection = scene.primitives.add(new Cesium.PolylineCollection());
  const trailCollection = scene.primitives.add(new Cesium.PolylineCollection());
  const groundTrackCollection = scene.primitives.add(new Cesium.PolylineCollection());
  const nadirCollection = scene.primitives.add(new Cesium.PolylineCollection());
  const nadirPoints = scene.primitives.add(new Cesium.PointPrimitiveCollection());

  let accentHex = accentColor || "#6CE5FF";
  let showOrbit = true;
  let showTrail = true;
  let showGroundTrack = true;
  let hasNadir = false;

  // Chronological contiguous recent calculated samples: { position, timeUtc, timestampMs }
  let trailSamples = [];

  const trailPolyline = trailCollection.add({
    positions: [],
    width: 3.4,
    show: false,
    material: Cesium.Material.fromType("PolylineOutline", {
      color: Cesium.Color.fromCssColorString("#EDF2FC").withAlpha(0.92),
      outlineWidth: 1.2,
      outlineColor: Cesium.Color.fromCssColorString(accentHex).withAlpha(0.85)
    })
  });

  const nadirPolyline = nadirCollection.add({
    positions: [],
    width: 1.15,
    show: false,
    material: Cesium.Material.fromType("PolylineDash", {
      color: Cesium.Color.fromCssColorString(accentHex).withAlpha(0.45),
      dashLength: 8
    })
  });

  const nadirPoint = nadirPoints.add({
    position: Cesium.Cartesian3.ZERO,
    pixelSize: 4.5,
    color: Cesium.Color.fromCssColorString(accentHex).withAlpha(0.9),
    outlineColor: Cesium.Color.fromCssColorString("#02050B"),
    outlineWidth: 1,
    show: false
  });

  function isAlive() {
    return Boolean(scene && !scene.isDestroyed());
  }

  function syncTrailPrimitive() {
    if (!isAlive()) return;
    const accent = Cesium.Color.fromCssColorString(accentHex);
    trailPolyline.material.uniforms.outlineColor = accent.withAlpha(0.85);
    if (trailSamples.length >= 2) {
      trailPolyline.positions = trailSamples.map((s) => s.position);
      trailPolyline.show = showTrail;
    } else {
      trailPolyline.positions = [];
      trailPolyline.show = false;
    }
  }

  function setAccentColor(hex) {
    accentHex = hex || "#6CE5FF";
    if (!isAlive()) return;
    const accent = Cesium.Color.fromCssColorString(accentHex);
    trailPolyline.material.uniforms.outlineColor = accent.withAlpha(0.85);
    nadirPolyline.material.uniforms.color = accent.withAlpha(0.45);
    nadirPoint.color = accent.withAlpha(0.9);
  }

  function updateNadir(longitude, latitude, satCartesian) {
    if (!isAlive()) return;
    const surface = Cesium.Cartesian3.fromDegrees(longitude, latitude, GROUND_TRACK_ALTITUDE_METERS);
    const accent = Cesium.Color.fromCssColorString(accentHex);
    nadirPolyline.positions = [satCartesian, surface];
    nadirPolyline.material.uniforms.color = accent.withAlpha(0.45);
    nadirPoint.position = surface;
    nadirPoint.color = accent.withAlpha(0.9);
    hasNadir = true;
    nadirPolyline.show = showGroundTrack;
    nadirPoint.show = showGroundTrack;
  }

  function appendSampleTo(list, sample, gapOpts) {
    const prev = list.length > 0 ? list[list.length - 1] : null;
    if (isDuplicateSample(prev, sample)) return false;
    if (prev && shouldResetTrail(prev, sample, gapOpts)) {
      list.length = 0;
    }
    list.push({
      position: Cesium.Cartesian3.clone(sample.position),
      timeUtc: sample.timeUtc || "",
      timestampMs: sample.timestampMs ?? null
    });
    if (list.length > maxTrailPoints) {
      list.splice(0, list.length - maxTrailPoints);
    }
    return true;
  }

  function appendTrailSample(sample) {
    if (!isAlive() || !sample?.position) return;
    if (appendSampleTo(trailSamples, sample)) {
      syncTrailPrimitive();
    }
  }

  /**
   * Hydrates the recent movement trail from persisted `/satellites/{id}/trail` points,
   * preserving any newer live samples already collected since the request began.
   */
  function setTrailHistory(points, hex = accentHex) {
    if (!isAlive()) return;
    accentHex = hex || accentHex;
    const merged = [];
    const gapOpts = { maxGapMs: TRAIL_GAP_MS, maxDistanceMeters: TRAIL_GAP_METERS };

    if (Array.isArray(points)) {
      for (const pt of points) {
        if (!Number.isFinite(pt.longitude) || !Number.isFinite(pt.latitude) || !Number.isFinite(pt.altitude_km)) {
          continue;
        }
        const date = parseUtcDate(pt.time_utc);
        appendSampleTo(
          merged,
          {
            position: Cesium.Cartesian3.fromDegrees(pt.longitude, pt.latitude, pt.altitude_km * 1000),
            timeUtc: pt.time_utc || "",
            timestampMs: date ? date.getTime() : null
          },
          gapOpts
        );
      }
    }

    const lastHydratedMs = merged.length > 0 ? merged[merged.length - 1].timestampMs : null;
    for (const live of trailSamples) {
      if (lastHydratedMs !== null && live.timestampMs !== null && live.timestampMs <= lastHydratedMs) {
        continue;
      }
      appendSampleTo(merged, live, gapOpts);
    }

    trailSamples = merged;
    syncTrailPrimitive();
  }

  function clearOrbitPath() {
    if (!isAlive()) return;
    orbitCollection.removeAll();
    groundTrackCollection.removeAll();
  }

  function clearAll() {
    if (!isAlive()) return;
    orbitCollection.removeAll();
    groundTrackCollection.removeAll();
    trailSamples = [];
    trailPolyline.positions = [];
    trailPolyline.show = false;
    hasNadir = false;
    nadirPolyline.show = false;
    nadirPoint.show = false;
  }

  function setOrbitPath(orbitData, hex = accentHex) {
    if (!isAlive()) return;
    accentHex = hex || accentHex;
    orbitCollection.removeAll();
    groundTrackCollection.removeAll();
    if (!orbitData || !Array.isArray(orbitData.points) || orbitData.points.length < 2) return;

    const baseColor = Cesium.Color.fromCssColorString(accentHex);
    const pastPositions = [];
    const futurePositions = [];

    for (const pt of orbitData.points) {
      if (!Number.isFinite(pt.longitude) || !Number.isFinite(pt.latitude) || !Number.isFinite(pt.altitude_km)) {
        continue;
      }
      const c = Cesium.Cartesian3.fromDegrees(pt.longitude, pt.latitude, pt.altitude_km * 1000);
      if (pt.is_future) {
        if (pastPositions.length > 0 && futurePositions.length === 0) pastPositions.push(c);
        futurePositions.push(c);
      } else {
        pastPositions.push(c);
      }
    }

    if (pastPositions.length >= 2) {
      orbitCollection.add({
        positions: pastPositions,
        width: 1.6,
        show: showOrbit,
        material: Cesium.Material.fromType("Color", { color: baseColor.withAlpha(0.34) })
      });
    }

    // Taper opacity near the end of the open 1-orbit ECEF window (Earth rotates ~23.5°
    // per LEO orbit, so the path does not close on itself) instead of ending abruptly.
    if (futurePositions.length >= 2) {
      const n = futurePositions.length;
      if (n < 12) {
        orbitCollection.add({
          positions: futurePositions,
          width: 2.5,
          show: showOrbit,
          material: Cesium.Material.fromType("PolylineGlow", {
            glowPower: 0.14,
            color: baseColor.withAlpha(0.84)
          })
        });
      } else {
        const cut1 = Math.max(2, Math.floor(n * 0.72));
        const cut2 = Math.max(cut1 + 1, Math.floor(n * 0.88));
        orbitCollection.add({
          positions: futurePositions.slice(0, cut1 + 1),
          width: 2.5,
          show: showOrbit,
          material: Cesium.Material.fromType("PolylineGlow", {
            glowPower: 0.14,
            color: baseColor.withAlpha(0.84)
          })
        });
        orbitCollection.add({
          positions: futurePositions.slice(cut1, cut2 + 1),
          width: 2.0,
          show: showOrbit,
          material: Cesium.Material.fromType("PolylineGlow", {
            glowPower: 0.1,
            color: baseColor.withAlpha(0.46)
          })
        });
        orbitCollection.add({
          positions: futurePositions.slice(cut2),
          width: 1.4,
          show: showOrbit,
          material: Cesium.Material.fromType("Color", { color: baseColor.withAlpha(0.18) })
        });
      }
    }

    if (Array.isArray(orbitData.ground_track_segments)) {
      for (const seg of orbitData.ground_track_segments) {
        if (!Array.isArray(seg) || seg.length < 2) continue;
        const coords = [];
        for (const pair of seg) {
          if (!Array.isArray(pair) || pair.length < 2) continue;
          const lon = Number(pair[0]);
          const lat = Number(pair[1]);
          if (Number.isFinite(lon) && Number.isFinite(lat)) {
            coords.push(lon, lat, GROUND_TRACK_ALTITUDE_METERS);
          }
        }
        if (coords.length >= 6) {
          groundTrackCollection.add({
            positions: Cesium.Cartesian3.fromDegreesArrayHeights(coords),
            width: 1.5,
            show: showGroundTrack,
            material: Cesium.Material.fromType("PolylineDash", {
              color: baseColor.withAlpha(0.5),
              dashLength: 10
            })
          });
        }
      }
    }
  }

  function setOrbitVisible(visible) {
    showOrbit = Boolean(visible);
    if (!isAlive()) return;
    for (let i = 0; i < orbitCollection.length; i += 1) {
      orbitCollection.get(i).show = showOrbit;
    }
  }

  function setTrailVisible(visible) {
    showTrail = Boolean(visible);
    if (!isAlive()) return;
    trailPolyline.show = showTrail && trailSamples.length >= 2;
  }

  function setGroundTrackVisible(visible) {
    showGroundTrack = Boolean(visible);
    if (!isAlive()) return;
    for (let i = 0; i < groundTrackCollection.length; i += 1) {
      groundTrackCollection.get(i).show = showGroundTrack;
    }
    nadirPolyline.show = showGroundTrack && hasNadir;
    nadirPoint.show = showGroundTrack && hasNadir;
  }

  return {
    setAccentColor,
    updateNadir,
    appendTrailSample,
    setTrailHistory,
    setOrbitPath,
    clearOrbitPath,
    clearAll,
    setOrbitVisible,
    setTrailVisible,
    setGroundTrackVisible
  };
}
