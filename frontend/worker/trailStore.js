// Bounded in-isolate ring buffer for recent calculated satellite trail points.
// Ephemeral across Cloudflare Worker isolate evictions (persistence_enabled: false).

const MAX_POINTS_PER_SAT = 180;
const MIN_INTERVAL_MS = 4500;
const RETENTION_MS = 24 * 3_600_000;

const trailsByNorad = new Map();

export function recordTrailPosition({
  noradId,
  timeUtc,
  latitude,
  longitude,
  altitudeKm,
  speedKmS,
  propagationModel,
  elementEpochUtc,
  dataStale
}) {
  const tsMs = Date.parse(timeUtc);
  if (!Number.isFinite(tsMs)) return false;

  let list = trailsByNorad.get(noradId);
  if (!list) {
    list = [];
    trailsByNorad.set(noradId, list);
  }

  if (list.length > 0) {
    const last = list[list.length - 1];
    if (Math.abs(tsMs - last._ms) < MIN_INTERVAL_MS) return false;
  }

  const cutoff = tsMs - RETENTION_MS;
  while (list.length > 0 && list[0]._ms < cutoff) {
    list.shift();
  }

  list.push({
    _ms: tsMs,
    time_utc: timeUtc,
    latitude: Number(latitude.toFixed(6)),
    longitude: Number(longitude.toFixed(6)),
    altitude_km: Number(altitudeKm.toFixed(3)),
    speed_km_s: Number.isFinite(speedKmS) ? Number(speedKmS.toFixed(4)) : null,
    propagation_model: propagationModel,
    element_epoch_utc: elementEpochUtc,
    data_stale: Boolean(dataStale)
  });

  if (list.length > MAX_POINTS_PER_SAT) {
    list.splice(0, list.length - MAX_POINTS_PER_SAT);
  }
  return true;
}

export function getTrailPoints(noradId, { limit = 120, sinceMinutes = null, nowMs = Date.now() } = {}) {
  const list = trailsByNorad.get(noradId);
  if (!list || list.length === 0) return [];

  const minMs =
    sinceMinutes !== null && Number.isFinite(sinceMinutes) && sinceMinutes > 0
      ? nowMs - sinceMinutes * 60_000
      : nowMs - RETENTION_MS;

  const filtered = list.filter((pt) => pt._ms >= minMs);
  const slice = filtered.slice(Math.max(0, filtered.length - limit));
  return slice.map(({ _ms, ...rest }) => rest);
}

export function clearTrailsForTests() {
  trailsByNorad.clear();
}
