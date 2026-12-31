import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** Where `beavory dev` serves the API during `vite dev`. */
const PLAYGROUND_SERVER = "http://127.0.0.1:4118";

/** The page has no version of its own: it is part of the CLI. */
const { version } = JSON.parse(readFileSync(new URL("../../packages/cli/package.json", import.meta.url), "utf8")) as { version: string };

/** 105 kB of rare signs, a tenth of what `npx @beavory/cli` downloads. The fonts of the device have them. */
const RARE_SIGNS = "inter-extra";

export default defineConfig({
  css: { postcss: { plugins: [{ postcssPlugin: "without-rare-signs", AtRule: { "font-face": rule => { if (rule.toString().includes(RARE_SIGNS)) rule.remove(); } } }] } },
  define: { CLI_VERSION: JSON.stringify(version) },
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: { proxy: { "/api": { target: PLAYGROUND_SERVER, changeOrigin: false } } },
  // The CLI serves the page, so it is built straight into that package.
  // These browsers know light-dark(); rewritten for older ones, it would not follow the theme inside React Flow.
  build: { outDir: "../../packages/cli/dist/playground-page", emptyOutDir: true, cssTarget: ["chrome123", "firefox120", "safari17.5"] },
});
