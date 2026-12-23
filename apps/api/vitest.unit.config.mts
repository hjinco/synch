import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    testTimeout: 20_000,
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["src/**/*.test.ts", "test/unit/**/*.test.ts"],
          isolate: false,
          setupFiles: ["./test/unit/setup.ts"],
        },
      },
      {
        extends: true,
        // Keep server processes and native resources isolated per file.
        test: { name: "self-host", include: ["test/self-host/**/*.test.ts"] },
      },
    ],
  },
});
