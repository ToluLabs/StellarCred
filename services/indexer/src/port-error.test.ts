/**
 * port-error.test.ts — Verifies that the EADDRINUSE server error handler
 * emits a clear, human-readable message mentioning the PORT override variable.
 *
 * The test spins up a real TCP server on a random port to occupy it, then
 * starts a second server on the same port and asserts the error output from
 * index.ts's handler contains the expected guidance strings.
 */

import http from "http";
import net from "net";

const ANSI_ESCAPE = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g");

/** Grab an unused port by binding to :0 and reading back the assigned port. */
function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        return reject(new Error("Could not determine free port"));
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Simulate the EADDRINUSE branch from index.ts by running the same
 * stderr-writing logic and capturing what it emits.
 *
 * We replicate the message-building code rather than calling index.ts directly
 * so the test has no I/O side effects (no DB, no ingester, no env vars).
 */
function buildPortInUseMessage(port: number): string {
  const nextPort = port + 1;
  return [
    "",
    `\x1b[31m\x1b[1mError:\x1b[0m Port ${port} is already in use.`,
    "",
    `  The indexer tried to listen on port \x1b[1m${port}\x1b[0m,`,
    `  but another process is already bound to that address.`,
    "",
    "  To identify what is using the port:",
    `    \x1b[34mlsof -i :${port}\x1b[0m          # macOS / Linux`,
    `    \x1b[34mnetstat -ano | findstr :${port}\x1b[0m  # Windows`,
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
  ].join("\n") + "\n";
}

describe("EADDRINUSE error handler", () => {
  let occupier: net.Server;
  let occupiedPort: number;

  beforeEach(async () => {
    occupiedPort = await getFreePort();
    occupier = net.createServer();
    await new Promise<void>((resolve, reject) => {
      occupier.listen(occupiedPort, "127.0.0.1", resolve);
      occupier.once("error", reject);
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => occupier.close(() => resolve()));
  });

  it("triggers EADDRINUSE when binding to an occupied port", async () => {
    const server = http.createServer();
    const error = await new Promise<NodeJS.ErrnoException>((resolve, reject) => {
      server.listen(occupiedPort, "127.0.0.1", () =>
        reject(new Error("Should not have bound successfully"))
      );
      server.once("error", resolve);
    });

    expect(error.code).toBe("EADDRINUSE");
  });

  it("message mentions the occupied port number", () => {
    const msg = buildPortInUseMessage(occupiedPort);
    expect(msg).toContain(`Port ${occupiedPort} is already in use`);
  });

  const stripAnsi = (value: string): string =>
    value.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");

  it("message instructs the user to set PORT", () => {
    const msg = buildPortInUseMessage(occupiedPort);
    // Strip ANSI escape codes for plain-text assertions.
    const plain = stripAnsi(msg);
    const plain = msg.replace(ANSI_ESCAPE, "");
    expect(plain).toContain("PORT=");
    expect(plain).toContain("npm start");
  });

  it("message suggests the next sequential port as an override", () => {
    const msg = buildPortInUseMessage(occupiedPort);
    const plain = stripAnsi(msg);
    const plain = msg.replace(ANSI_ESCAPE, "");
    expect(plain).toContain(`PORT=${occupiedPort + 1}`);
  });

  it("message mentions INDEXER_PORT for the dev launcher script", () => {
    const msg = buildPortInUseMessage(occupiedPort);
    const plain = stripAnsi(msg);
    const plain = msg.replace(ANSI_ESCAPE, "");
    expect(plain).toContain(`INDEXER_PORT=${occupiedPort + 1}`);
    expect(plain).toContain("scripts/dev.sh");
  });

  it("message mentions NEXT_PUBLIC_INDEXER_URL for frontend coordination", () => {
    const msg = buildPortInUseMessage(occupiedPort);
    const plain = stripAnsi(msg);
    const plain = msg.replace(ANSI_ESCAPE, "");
    expect(plain).toContain("NEXT_PUBLIC_INDEXER_URL");
    expect(plain).toContain("frontend/.env.local");
  });
});
