// Cached procedural canvas targeting reticle for the selected satellite billboard.

const RETICLE_CACHE = new Map();

export function getSelectedReticleIcon(hexColor) {
  const key = hexColor || "#6CE5FF";
  if (RETICLE_CACHE.has(key)) return RETICLE_CACHE.get(key);

  const size = 64;
  const half = size / 2;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");

  if (ctx) {
    const grad = ctx.createRadialGradient(half, half, 4, half, half, 24);
    grad.addColorStop(0, `${key}80`);
    grad.addColorStop(0.55, `${key}1F`);
    grad.addColorStop(1, `${key}00`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(half, half, 24, 0, Math.PI * 2);
    ctx.fill();

    // Segmented aerospace reticle arc brackets
    ctx.strokeStyle = `${key}CC`;
    ctx.lineWidth = 1.9;
    const gap = 0.28;
    for (let i = 0; i < 4; i += 1) {
      const start = i * (Math.PI / 2) + gap;
      const end = (i + 1) * (Math.PI / 2) - gap;
      ctx.beginPath();
      ctx.arc(half, half, 17, start, end);
      ctx.stroke();
    }

    // Cardinal index ticks
    ctx.strokeStyle = key;
    ctx.lineWidth = 1.8;
    const ticks = [
      [half, 7, half, 13],
      [half, size - 13, half, size - 7],
      [7, half, 13, half],
      [size - 13, half, size - 7, half]
    ];
    for (const [x1, y1, x2, y2] of ticks) {
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }

    // Crisp core marker
    ctx.fillStyle = "#02050B";
    ctx.beginPath();
    ctx.arc(half, half, 6.8, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#EDF2FC";
    ctx.beginPath();
    ctx.arc(half, half, 4.8, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = key;
    ctx.beginPath();
    ctx.arc(half, half, 3.2, 0, Math.PI * 2);
    ctx.fill();
  }

  const dataUrl = canvas.toDataURL("image/png");
  RETICLE_CACHE.set(key, dataUrl);
  return dataUrl;
}
