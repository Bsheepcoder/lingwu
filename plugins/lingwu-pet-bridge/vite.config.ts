import { vettaPluginFederation } from "@vetta-org/plugin-vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    vettaPluginFederation({
      name: "lingwu_pet_bridge",
      entry: "./src/index.tsx",
      expose: "./plugin",
      package: true,
    }),
  ],
  esbuild: { jsx: "automatic", jsxImportSource: "react" },
});
