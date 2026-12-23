import { plugin } from "bun";

Reflect.deleteProperty(globalThis, "Worker");
plugin({
  name: "obsidian-tests",
  setup(build) {
    build.onResolve({ filter: /^obsidian$/ }, () => ({
      path: import.meta.resolveSync("../src/test-stubs/obsidian.ts"),
    }));
    build.onResolve({ filter: /^@codemirror\/state$/ }, () => ({
      path: import.meta.resolveSync("@codemirror/state"),
    }));
  },
});
