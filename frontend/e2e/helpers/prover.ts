/**
 * Deterministic prover worker for the frontend flow suite.
 *
 * The real prover runs UltraHonk WASM in a Web Worker (covered separately by
 * `e2e/browser-prover-e2e.spec.ts`). For fast, stable UI flow tests we replace
 * `window.Worker` with a stub that speaks the same `proof-protocol.ts`
 * messages and returns a fixed proof/public-inputs pair after a few ticks.
 */

import type { Page } from "@playwright/test";

export async function installStubProverWorker(page: Page): Promise<void> {
  await page.addInitScript(() => {
    class StubProverWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onmessageerror: ((event: unknown) => void) | null = null;

      constructor(_url: string | URL, _options?: WorkerOptions) {
        setTimeout(
          () =>
            this.emit({
              event: "ready",
              crossOriginIsolated: false,
              hardwareConcurrency: 2,
            }),
          0,
        );
      }

      private emit(data: unknown): void {
        this.onmessage?.({ data });
      }

      postMessage(message: unknown): void {
        const command = (message ?? {}) as { command?: string; jobId?: number };
        if (command.command !== "prove") {
          setTimeout(() => this.emit({ event: "done", jobId: command.jobId }), 0);
          return;
        }

        const jobId = command.jobId;
        setTimeout(
          () => this.emit({ event: "progress", jobId, stage: "witness" }),
          5,
        );
        setTimeout(
          () => this.emit({ event: "progress", jobId, stage: "circuit" }),
          10,
        );
        setTimeout(
          () => this.emit({ event: "progress", jobId, stage: "proof" }),
          15,
        );
        setTimeout(
          () =>
            this.emit({
              event: "result",
              jobId,
              proof: new Uint8Array(
                Array.from({ length: 32 }, (_, i) => (i + 1) % 256),
              ),
              publicInputs: new Uint8Array(32).fill(2),
            }),
          20,
        );
      }

      terminate(): void {}
    }

    Object.defineProperty(window, "Worker", {
      configurable: true,
      writable: true,
      value: StubProverWorker,
    });
  });
}
