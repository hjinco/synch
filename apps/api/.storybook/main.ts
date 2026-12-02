import type { StorybookConfig } from "@storybook/react-vite";

const config: StorybookConfig = {
  stories: ["../web/stories/**/*.stories.tsx"],
  staticDirs: ["./public", "../web/static"],
  core: { disableTelemetry: true },
  framework: {
    name: "@storybook/react-vite",
    options: { builder: { viteConfigPath: ".storybook/vite.config.mts" } },
  },
};
export default config;
