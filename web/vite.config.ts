import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { readBuildInfo, readPackageVersion, resolveBuildInfo, runGit } from "../scripts/build-info.mjs";

// Version info of this build (scripts/build-info.mjs). `npm run build*` writes the JSON first, so the web bundle and the
// API bundles of one build carry the same commit; without the file (a bare `vite build`) it is resolved here instead.
const buildInfo = readBuildInfo() ?? resolveBuildInfo({ env: process.env, git: (a) => runGit(a), version: readPackageVersion() });

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  define: { __EDGEMIND_BUILD__: JSON.stringify(buildInfo) },
  // changeOrigin: false keeps the browser Host so the API's Origin (CSRF) check matches in dev.
  server: { proxy: { "/api": { target: "http://127.0.0.1:8787", changeOrigin: false } } },
  build: { outDir: "dist", emptyOutDir: true },
});
