import { plugin } from "bun";

Reflect.deleteProperty(globalThis, "Worker");
plugin({
  name: "obsidian-stub",
  setup(build) {
    build.onResolve({ filter: /^obsidian$/ }, () => ({
      path: import.meta.resolveSync("../../apps/obsidian-plugin/src/test-stubs/obsidian.ts"),
    }));
  },
});
