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
  plugins: [
    tanstackStart({
      router: { routeTreeFileHeader: ["// @ts-nocheck", "// noinspection JSUnusedGlobalSymbols"] },
      spa: { maskPath: "/device" },
    }),
    tailwindcss(),
    react(),
    {
      name: "server-module-type",
      applyToEnvironment: (environment) => environment.name === "ssr",
      generateBundle() {
        // Start's prerenderer imports server.js by name.
        this.emitFile({ type: "asset", fileName: "package.json", source: '{"type":"module"}\n' });
      },
    },
  ],
  // Wrangler watches web/ for source changes. Keep prerender output outside it.
  build: { outDir: resolve(import.meta.dirname, "generated"), target: "es2022" },
  // Share the Start server build between workerd and the self-hosted Bun bundle.
  ssr: { noExternal: true, resolve: { conditions: ["workerd", "node", "module", "production"] } },
  environments: {
    client: { build: { outDir: resolve(import.meta.dirname, "public"), emptyOutDir: true } },
  },
  server: {
    host: "127.0.0.1",
    strictPort: true,
    proxy: {
      "^/(signin|signup)/?(\\?|$)": apiProxy,
      "/assets/": apiProxy,
      "/api": apiProxy,
      "/v1": apiProxy,
    },
  },
});
