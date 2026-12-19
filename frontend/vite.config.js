import { defineConfig } from "vite";
import cesium from "vite-plugin-cesium";

const RETIRED_RAILWAY_API_RE = /^https?:\/\/voyager-api-production\.up\.railway\.app\/?$/i;

export default defineConfig(() => {
  const configuredApiBase = (process.env.VITE_API_BASE_URL || "").trim();
  const define = RETIRED_RAILWAY_API_RE.test(configuredApiBase)
    ? { "import.meta.env.VITE_API_BASE_URL": JSON.stringify("/api") }
    : {};

  return {
    base: process.env.VITE_BASE_PATH || "/",
    plugins: [cesium()],
    define,
    server: {
      host: "127.0.0.1",
      port: 5173
    },
    preview: {
      host: "127.0.0.1",
      port: 4173
    }
  };
});
