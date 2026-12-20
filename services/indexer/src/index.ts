/**
 * index.ts — Entrypoint.
 *
 * Wires together config → DB → ingester → HTTP API.
 * Order of operations:
 *   1. Load config (validates required env vars early).
 *   2. Create and migrate the database.
 *   3. Start the event ingester (background polling loop).
 *   4. Start the HTTP server.
 *   5. On SIGINT / SIGTERM: stop ingester, close DB, exit cleanly.
 */

import "dotenv/config";
import http from "http";
import { loadConfig } from "./config";
import { createDb } from "./db";
import { createIngester } from "./ingester";
import { createIntegrityChecker } from "./integrity";
import { buildApp } from "./api";
import { logger } from "./logging";

async function main(): Promise<void> {
  const config = loadConfig();

  // ── Database ────────────────────────────────────────────────────────────
  const db = createDb(config);
  await db.migrate();
  logger.info("indexer_database_ready", { db_driver: config.dbDriver });

  // ── Ingester ────────────────────────────────────────────────────────────
  const ingester = createIngester(config, db);
  ingester.start();

  // ── On-chain data-integrity checks (#612) ────────────────────────────────
  // Periodically re-reads a rotating sample of claims out of contract state so
  // drift in the event-derived table surfaces as a metric instead of silently
  // wrong answers for consumers.
  const integrity = createIntegrityChecker(config, db);
  integrity.start();

  // ── HTTP API ──────────────────────────────────────────────────────────────
  const app = buildApp(db, ingester, config, integrity);
  const server = http.createServer(app);

  await new Promise<void>((resolve, reject) => {
    server.listen(config.port, () => resolve());
    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        // Print a human-readable message before rejecting so newcomers
        // understand what went wrong and how to fix it, rather than seeing
        // a raw EADDRINUSE stack trace.
        const nextPort = config.port + 1;
        process.stderr.write(
          [
            "",
            `\x1b[31m\x1b[1mError:\x1b[0m Port ${config.port} is already in use.`,
            "",
            `  The indexer tried to listen on port \x1b[1m${config.port}\x1b[0m,`,
            `  but another process is already bound to that address.`,
            "",
            "  To identify what is using the port:",
            `    \x1b[34mlsof -i :${config.port}\x1b[0m          # macOS / Linux`,
            `    \x1b[34mnetstat -ano | findstr :${config.port}\x1b[0m  # Windows`,
            "",
            `  To start the indexer on a different port, set \x1b[1mPORT\x1b[0m:`,
            `    \x1b[34mPORT=${nextPort} npm start\x1b[0m`,
            `    \x1b[34mPORT=${nextPort} npm run dev\x1b[0m`,
            "",
            `  If you are using the dev launcher script:`,
            `    \x1b[34mINDEXER_PORT=${nextPort} ./scripts/dev.sh\x1b[0m`,
            "",
            "  Note: if you change PORT, also update \x1b[1mNEXT_PUBLIC_INDEXER_URL\x1b[0m in",
            "    frontend/.env.local  to point at the new port, e.g.:",
            `    \x1b[34mNEXT_PUBLIC_INDEXER_URL=http://localhost:${nextPort}\x1b[0m`,
            "",
          ].join("\n") + "\n",
        );
      }
      reject(err);
    });
  });
  logger.info("indexer_listening", { port: config.port });

  // ── Graceful shutdown ───────────────────────────────────────────────────
  const shutdown = async (): Promise<void> => {
    logger.info("indexer_shutting_down");
    ingester.stop();
    await ingester.shutdown();
    await integrity.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
    logger.info("indexer_stopped");
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  logger.error("indexer_startup_failed", { error: err });
  process.exit(1);
});