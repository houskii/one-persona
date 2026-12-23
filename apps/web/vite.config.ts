import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/**
 * Vite build for the L1 web workbench.
 *
 * - `dist/` is a completely static bundle served by `op-server`'s `staticDir`
 *   hook (zero Node frontend runtime in production).
 * - Relative base (`./`) lets the bundle be hosted under any path prefix.
 * - Dev server proxies `/api` to the gateway so `pnpm dev` works against a
 *   live `op-server` on 127.0.0.1:8765.
 */
export default defineConfig({
  base: "./",
  plugins: [react()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 900,
  },
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8765",
        changeOrigin: false,
        ws: true,
      },
    },
  },
});
