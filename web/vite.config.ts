import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

// The dashboard talks to the ulcode API on the same origin in production (served by
// server.ts) or proxied to :20789 during `vite dev`.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      "/api": "http://localhost:20789",
      "/v1": "http://localhost:20789",
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
})
