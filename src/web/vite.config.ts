import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "node:path";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  root: import.meta.dirname,
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "src"),
    },
  },
  build: {
    outDir: resolve(import.meta.dirname, "../../web-dist"),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/rpc": "http://127.0.0.1:7421",
      "/api": "http://127.0.0.1:7421",
      "/health": "http://127.0.0.1:7421",
      "/ws": {
        target: "ws://127.0.0.1:7421",
        ws: true,
      },
    },
  },
});
