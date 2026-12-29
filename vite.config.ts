import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// GitHub Pages serves this project at /file-converter/. Grok Build and local
// builds stay at /. Enable the subpath only when GITHUB_PAGES=true.
const base = process.env.GITHUB_PAGES === "true" ? "/file-converter/" : "/";

export default defineConfig({
  base,
  plugins: [react()],
  worker: {
    format: "es",
  },
  optimizeDeps: {
    exclude: ["@jsquash/webp", "@jsquash/jpeg"],
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
  },
});
