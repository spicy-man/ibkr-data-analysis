import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOOPBACK = ["127", "0", "0", "1"].join(".");
const API_TARGET = ["http:", "", `${LOOPBACK}:8000`].join("/");

export default defineConfig({
  root: __dirname,
  base: process.env.VITE_BASE_PATH || "/",
  plugins: [react()],
  server: {
    host: LOOPBACK,
    port: 5173,
    proxy: {
      "/api": API_TARGET,
    },
  },
  build: {
    outDir: path.join(__dirname, "dist"),
    emptyOutDir: true,
  },
});
