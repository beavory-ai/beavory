import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** Where `beavory dev` serves the API during `vite dev`. */
const PLAYGROUND_SERVER = "http://127.0.0.1:4118";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: { proxy: { "/api": { target: PLAYGROUND_SERVER, changeOrigin: false } } },
  // The CLI serves the page, so it is built straight into that package.
  build: { outDir: "../../packages/cli/dist/playground-page", emptyOutDir: true },
});
