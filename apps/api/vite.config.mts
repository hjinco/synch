import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const webRoot = resolve(import.meta.dirname, "web");
// Keep the browser's Host header for Better Auth's origin check.
const apiProxy = { target: "http://127.0.0.1:8787", changeOrigin: false };

export default defineConfig({
  root: webRoot,
  publicDir: "static",
  resolve: { tsconfigPaths: true },
  plugins: [tanstackStart({ spa: { maskPath: "/signin" } }), tailwindcss(), react()],
  // Wrangler watches web/ for source changes. Keep prerender output outside it.
  build: { outDir: resolve(import.meta.dirname, "dist/web"), target: "es2022" },
  environments: {
    client: { build: { outDir: resolve(import.meta.dirname, "public"), emptyOutDir: true } },
  },
  server: {
    host: "127.0.0.1",
    strictPort: true,
    proxy: { "/api": apiProxy, "/v1": apiProxy },
  },
});
