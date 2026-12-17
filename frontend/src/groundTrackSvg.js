// Pure equirectangular SVG generator for the compact 2D ground-track plot.
// Plots only real backend-propagated antimeridian-split [longitude, latitude] coordinates.

const WIDTH = 280;
const HEIGHT = 112;
const PAD_LEFT = 22;
const PAD_RIGHT = 6;
const PAD_TOP = 6;
const PAD_BOTTOM = 16;
const PLOT_W = WIDTH - PAD_LEFT - PAD_RIGHT;
const PLOT_H = HEIGHT - PAD_TOP - PAD_BOTTOM;

export function projectEquirectangular(lon, lat) {
  const x = PAD_LEFT + ((lon + 180) / 360) * PLOT_W;
  const y = PAD_TOP + ((90 - lat) / 180) * PLOT_H;
  return { x: Number(x.toFixed(2)), y: Number(y.toFixed(2)) };
}

function escapeAttr(value) {
  return String(value).replace(/[^#a-zA-Z0-9(),.%\s-]/g, "");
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
  accentColor = "#8AEBFF",
  showTrack = true
} = {}) {
  const color = escapeAttr(accentColor || "#8AEBFF");

  // Horizontal latitude graticule (-60, -30, 0, +30, +60)
  const latLines = [-60, -30, 0, 30, 60]
    .map((lat) => {
      const { y } = projectEquirectangular(0, lat);
      const isEquator = lat === 0;
      const stroke = isEquator ? "rgba(148,163,184,0.28)" : "rgba(148,163,184,0.12)";
      const dash = isEquator ? "" : ' stroke-dasharray="2 3"';
      return `<line x1="${PAD_LEFT}" y1="${y}" x2="${PAD_LEFT + PLOT_W}" y2="${y}" stroke="${stroke}" stroke-width="0.75"${dash} />`;
    })
    .join("");

  // Vertical longitude graticule (-120, -60, 0, +60, +120)
  const lonLines = [-120, -60, 0, 60, 120]
    .map((lon) => {
      const { x } = projectEquirectangular(lon, 0);
      const isPrime = lon === 0;
      const stroke = isPrime ? "rgba(148,163,184,0.24)" : "rgba(148,163,184,0.10)";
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
      return `<text x="${PAD_LEFT - 4}" y="${(y + 2.5).toFixed(2)}" text-anchor="end" fill="#64748B" font-size="7" font-family="Spline Sans Mono, monospace">${text}</text>`;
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
      return `<text x="${x}" y="${HEIGHT - 4}" text-anchor="${anchor}" fill="#64748B" font-size="7" font-family="Spline Sans Mono, monospace">${text}</text>`;
    })
    .join("");

  const trackMarkup =
    showTrack && Array.isArray(segments)
      ? segments
          .map((seg) => buildPolylinePath(seg))
          .filter(Boolean)
          .map(
            (pts) =>
              `<polyline points="${pts}" fill="none" stroke="${color}" stroke-opacity="0.72" stroke-width="1.35" stroke-linejoin="round" stroke-linecap="round" />`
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
      `<circle cx="${x}" cy="${y}" r="5" fill="${color}" fill-opacity="0.22" />`,
      `<circle cx="${x}" cy="${y}" r="2.6" fill="${color}" stroke="#04070E" stroke-width="1.1" />`
    ].join("");
  }

  return `<svg viewBox="0 0 ${WIDTH} ${HEIGHT}" class="block h-auto w-full" role="img" aria-label="Equirectangular ground track projection">
  <rect x="${PAD_LEFT}" y="${PAD_TOP}" width="${PLOT_W}" height="${PLOT_H}" rx="2" fill="rgba(4,7,14,0.68)" stroke="rgba(148,163,184,0.18)" stroke-width="0.75" />
  ${latLines}
  ${lonLines}
  ${trackMarkup}
  ${markerMarkup}
  ${yLabels}
  ${xLabels}
</svg>`;
}
