import { httpServer } from "./app.js";
import { logger } from "./lib/logger.js";
import { runBootDiagnostics } from "./lib/whatsapp.js";

// Default 8080 (Dockerfile EXPOSE). Hosts inject PORT:
// Render -> PORT env, Hugging Face -> 7860, local dev -> 8080.
const rawPort = process.env["PORT"] || "8080";

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

httpServer.listen(port, "0.0.0.0", () => {
  logger.info({ port }, "Server listening");
  // Boot diagnostics (Chromium version, WhatsApp reachability, headless launch). Runs once, 5 s after start,
  // never blocks requests, and only logs.
  setTimeout(() => {
    void runBootDiagnostics();
  }, 5000).unref();
});
