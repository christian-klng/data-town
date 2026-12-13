import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Oberfläche: Quellcode in ui/, Ergebnis in dist/ui (wird vom Webserver ausgeliefert).
// Entwicklung: "npm run dev:ui" startet Vite auf Port 5173 und leitet Schnittstellen an den Webserver (3000) weiter.
export default defineConfig({
  root: "ui",
  plugins: [react()],
  build: {
    outDir: "../dist/ui",
    emptyOutDir: true,
    // Admin-Oberfläche, wird einmal geladen: ein Bundle reicht.
    chunkSizeWarningLimit: 800,
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://localhost:3000",
      "/auth": "http://localhost:3000",
      "/health": "http://localhost:3000",
      // OAuth und MCP für KI-Werkzeuge; /oauth/freigabe und /oauth/fehler sind Seiten der Oberfläche.
      "/oauth/register": "http://localhost:3000",
      "/oauth/authorize": "http://localhost:3000",
      "/oauth/token": "http://localhost:3000",
      "/oauth/revoke": "http://localhost:3000",
      "/.well-known": "http://localhost:3000",
      "/mcp": "http://localhost:3000",
    },
  },
});
