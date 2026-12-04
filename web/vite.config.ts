import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const specs = fileURLToPath(new URL("../specs", import.meta.url));
// Optional: the local demo deployment, for sample hook addresses (read-only).
const deployments = fileURLToPath(new URL("../contracts/deployments", import.meta.url));

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    fs: {
      // Types and fixtures live in ../specs (owned by the orchestrator).
      allow: [".", specs, deployments],
    },
  },
});
