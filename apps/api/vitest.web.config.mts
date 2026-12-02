import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [react()],
  test: {
    environment: "jsdom",
    environmentOptions: { jsdom: { url: "http://localhost:3000/" } },
    include: ["web/src/**/*.test.ts", "web/src/**/*.test.tsx"],
    setupFiles: ["./web/src/test-setup.ts"],
  },
});
