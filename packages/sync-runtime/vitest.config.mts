export default {
  test: {
    environment: "node",
    pool: "threads",
    isolate: false,
    setupFiles: ["./tests/setup.ts"],
    include: ["tests/**/*.test.ts"],
  },
};
