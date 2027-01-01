import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "node:path";

const proxyTarget = process.env.PIPA_PROXY_TARGET || "http://127.0.0.1:7421";
const webPort = Number(process.env.PIPA_WEB_PORT || 5173);
const outDir = process.env.PIPA_WEB_OUT_DIR
  ? resolve(process.env.PIPA_WEB_OUT_DIR)
  : resolve(import.meta.dirname, "../../web-dist");

export default defineConfig({
  plugins: [react(), tailwindcss()],
  root: import.meta.dirname,
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "src"),
    },
  },
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    host: "127.0.0.1",
    port: Number.isFinite(webPort) && webPort > 0 ? webPort : 5173,
    proxy: {
      "/rpc": proxyTarget,
      "/api": proxyTarget,
      "/health": proxyTarget,
    },
  },
});
