// Pure SVG generators for the 2D equirectangular ground-track plot and
// the logarithmic orbital altitude regime gauge.
// Plots only real backend-propagated values; all attributes are sanitized.

const WIDTH = 264;
const HEIGHT = 108;
const PAD_LEFT = 22;
const PAD_RIGHT = 6;
const PAD_TOP = 6;
const PAD_BOTTOM = 16;
const PLOT_W = WIDTH - PAD_LEFT - PAD_RIGHT;
const PLOT_H = HEIGHT - PAD_TOP - PAD_BOTTOM;

const MONO_FONT = "JetBrains Mono, ui-monospace, SFMono-Regular, monospace";

function sanitizeColor(value, fallback = "#6CE5FF") {
  const cleaned = String(value || "").replace(/[^#a-zA-Z0-9(),.%\s-]/g, "").trim();
  return cleaned || fallback;
}

export function projectEquirectangular(lon, lat) {
  const x = PAD_LEFT + ((lon + 180) / 360) * PLOT_W;
  const y = PAD_TOP + ((90 - lat) / 180) * PLOT_H;
  return { x: Number(x.toFixed(2)), y: Number(y.toFixed(2)) };
}

function buildPolylinePath(segment) {
  const coords = [];
  for (const pair of segment) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const lon = Number(pair[0]);
    const lat = Number(pair[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    const { x, y } = projectEquirectangular(lon, lat);
    coords.push(`${x},${y}`);
  }
  return coords.length >= 2 ? coords.join(" ") : "";
}

export function renderGroundTrackSvg({
  segments = [],
  position = null,
  accentColor = "#6CE5FF",
  showTrack = true
} = {}) {
  const color = sanitizeColor(accentColor);

  const latLines = [-60, -30, 0, 30, 60]
    .map((lat) => {
      const { y } = projectEquirectangular(0, lat);
      const isEq = lat === 0;
      const stroke = isEq ? "rgba(148,170,214,0.28)" : "rgba(148,170,214,0.1)";
      const dash = isEq ? "" : ' stroke-dasharray="2 3"';
      return `<line x1="${PAD_LEFT}" y1="${y}" x2="${PAD_LEFT + PLOT_W}" y2="${y}" stroke="${stroke}" stroke-width="0.75"${dash} />`;
    })
    .join("");

  const lonLines = [-120, -60, 0, 60, 120]
    .map((lon) => {
      const { x } = projectEquirectangular(lon, 0);
      const isPrime = lon === 0;
      const stroke = isPrime ? "rgba(148,170,214,0.24)" : "rgba(148,170,214,0.09)";
      const dash = isPrime ? "" : ' stroke-dasharray="2 3"';
      return `<line x1="${x}" y1="${PAD_TOP}" x2="${x}" y2="${PAD_TOP + PLOT_H}" stroke="${stroke}" stroke-width="0.75"${dash} />`;
    })
    .join("");

  const yLabels = [
    { lat: 60, text: "60N" },
    { lat: 0, text: "0°" },
    { lat: -60, text: "60S" }
  ]
    .map(({ lat, text }) => {
      const { y } = projectEquirectangular(0, lat);
      return `<text x="${PAD_LEFT - 4}" y="${(y + 2.4).toFixed(2)}" text-anchor="end" fill="#6C7B99" font-size="6.8" font-family="${MONO_FONT}">${text}</text>`;
    })
    .join("");

  const xLabels = [
    { lon: -180, text: "180W", anchor: "start" },
    { lon: -90, text: "90W", anchor: "middle" },
    { lon: 0, text: "0°", anchor: "middle" },
    { lon: 90, text: "90E", anchor: "middle" },
    { lon: 180, text: "180E", anchor: "end" }
  ]
    .map(({ lon, text, anchor }) => {
      const { x } = projectEquirectangular(lon, 0);
      return `<text x="${x}" y="${HEIGHT - 4}" text-anchor="${anchor}" fill="#6C7B99" font-size="6.8" font-family="${MONO_FONT}">${text}</text>`;
    })
    .join("");

  const trackMarkup =
    showTrack && Array.isArray(segments)
      ? segments
          .map((seg) => buildPolylinePath(seg))
          .filter(Boolean)
          .map(
            (pts) =>
              `<polyline points="${pts}" fill="none" stroke="${color}" stroke-opacity="0.76" stroke-width="1.35" stroke-linejoin="round" stroke-linecap="round" />`
          )
          .join("")
      : "";

  let markerMarkup = "";
  if (
    position &&
    Number.isFinite(position.longitude) &&
    Number.isFinite(position.latitude)
  ) {
    const { x, y } = projectEquirectangular(position.longitude, position.latitude);
    markerMarkup = [
      `<circle cx="${x}" cy="${y}" r="5.2" fill="${color}" fill-opacity="0.22" />`,
      `<circle cx="${x}" cy="${y}" r="2.5" fill="${color}" stroke="#02050B" stroke-width="1.1" />`
    ].join("");
  }

  return `<svg viewBox="0 0 ${WIDTH} ${HEIGHT}" style="display:block;width:100%;height:auto;" role="img" aria-label="Equirectangular ground track projection">
  <rect x="${PAD_LEFT}" y="${PAD_TOP}" width="${PLOT_W}" height="${PLOT_H}" rx="2" fill="rgba(2,5,12,0.72)" stroke="rgba(148,170,214,0.16)" stroke-width="0.75" />
  ${latLines}
  ${lonLines}
  ${trackMarkup}
  ${markerMarkup}
  ${yLabels}
  ${xLabels}
</svg>`;
}

const LOG_MIN = Math.log10(150);
const LOG_MAX = Math.log10(45_000);
const GAUGE_W = 264;
const GAUGE_H = 26;
const BAR_Y = 7;

function altitudeToX(km) {
  const clamped = Math.min(Math.max(km, 150), 45_000);
  const ratio = (Math.log10(clamped) - LOG_MIN) / (LOG_MAX - LOG_MIN);
  return Number((2 + ratio * (GAUGE_W - 4)).toFixed(2));
}

/**
 * Logarithmic hairline orbital-regime gauge (150 km to 45,000 km) showing
 * LEO (< 2,000 km), MEO (2,000–35,000 km), and GEO (~35,786 km) bands.
 */
export function renderAltitudeGaugeSvg(altitudeKm = null, accentColor = "#6CE5FF") {
  const color = sanitizeColor(accentColor);
  const xLeoEnd = altitudeToX(2000);
  const xGeo = altitudeToX(35_786);

  const leoMid = ((2 + xLeoEnd) / 2).toFixed(2);
  const meoMid = ((xLeoEnd + xGeo) / 2).toFixed(2);
  const geoMid = Math.min(GAUGE_W - 14, xGeo + 4).toFixed(2);

  let indicator = "";
  let fill = "";
  if (typeof altitudeKm === "number" && Number.isFinite(altitudeKm) && altitudeKm > 0) {
    const x = altitudeToX(altitudeKm);
    fill = `<rect x="2" y="${BAR_Y}" width="${Math.max(0, x - 2).toFixed(2)}" height="3" rx="1.5" fill="${color}" fill-opacity="0.48" />`;
    indicator = [
      `<line x1="${x}" y1="${BAR_Y - 4}" x2="${x}" y2="${BAR_Y + 7}" stroke="${color}" stroke-width="1.75" stroke-linecap="round" />`,
      `<circle cx="${x}" cy="${BAR_Y + 1.5}" r="2.6" fill="${color}" stroke="#02050B" stroke-width="0.9" />`
    ].join("");
  }

  const label =
    typeof altitudeKm === "number" && Number.isFinite(altitudeKm)
      ? `Logarithmic altitude regime indicator at ${altitudeKm.toFixed(1)} kilometers`
      : "Logarithmic altitude regime indicator";

  return `<svg viewBox="0 0 ${GAUGE_W} ${GAUGE_H}" style="display:block;width:100%;height:auto;" role="img" aria-label="${label}">
  <rect x="2" y="${BAR_Y}" width="${GAUGE_W - 4}" height="3" rx="1.5" fill="rgba(148,170,214,0.14)" />
  <line x1="${xLeoEnd}" y1="${BAR_Y - 2}" x2="${xLeoEnd}" y2="${BAR_Y + 5}" stroke="rgba(148,170,214,0.34)" stroke-width="0.9" />
  <line x1="${xGeo}" y1="${BAR_Y - 2}" x2="${xGeo}" y2="${BAR_Y + 5}" stroke="rgba(148,170,214,0.34)" stroke-width="0.9" />
  ${fill}
  ${indicator}
  <text x="${leoMid}" y="22" text-anchor="middle" fill="#6C7B99" font-size="7" letter-spacing="0.08em" font-family="${MONO_FONT}">LEO</text>
  <text x="${meoMid}" y="22" text-anchor="middle" fill="#6C7B99" font-size="7" letter-spacing="0.08em" font-family="${MONO_FONT}">MEO</text>
  <text x="${geoMid}" y="22" text-anchor="middle" fill="#6C7B99" font-size="7" letter-spacing="0.08em" font-family="${MONO_FONT}">GEO</text>
</svg>`;
}
