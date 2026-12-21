import fs from "fs";
import os from "os";
import path from "path";
import type { Config } from "./config";
import type { Db } from "./db";
import {
  AdaptiveBatchSizer,
  parseBackfillArgs,
  readCheckpoint,
  runBackfill,
  type BackfillOptions,
} from "./backfill";
import * as ingester from "./ingester";

const CONTRACT = "CCONTRACT";

const config = {
  horizonUrl: "https://horizon.test",
  proofRegistryContractId: CONTRACT,
  startLedger: 0,
  finalityLag: 6,
} as unknown as Config;

type Ev = { paging_token: string; ledger: number; contract_id: string; topic: string[]; value: string; ledger_closed_at: string };

const ev = (ledger: number, i = 0): Ev => ({
  paging_token: `${ledger}-${i}`,
  ledger,
  contract_id: CONTRACT,
  topic: [],
  value: "",
  ledger_closed_at: "2026-01-01T00:00:00Z",
});

const makeDb = () => {
  const db = {
    upsertClaim: jest.fn(),
    revokeClaim: jest.fn(),
    getLastLedger: jest.fn(),
    setLastLedger: jest.fn(),
    enqueueWebhookEvent: jest.fn(),
  };
  return { db, asDb: db as unknown as Db };
};

/** Fake Horizon: head ledger plus an ordered event log paged by token. */
const makeHorizon = (head: number, events: Ev[], failOnCall?: number) => {
  let calls = 0;
  const fetchImpl = jest.fn(async (input: string) => {
    calls++;
    const url = new URL(input);
    if (url.pathname === "/ledgers") {
      return new Response(JSON.stringify({ _embedded: { records: [{ sequence: String(head) }] } }));
    }
    if (failOnCall !== undefined && calls === failOnCall) {
      return new Response("bad request", { status: 400 });
    }
    const limit = Number(url.searchParams.get("limit"));
    const cursor = url.searchParams.get("cursor");
    let start = 0;
    if (cursor && cursor.includes("-")) {
      start = events.findIndex((e) => e.paging_token === cursor) + 1;
    } else if (cursor) {
      const afterLedger = Number(cursor) / 100_000;
      start = events.findIndex((e) => e.ledger > afterLedger);
      if (start < 0) start = events.length;
    }
    return new Response(JSON.stringify({ _embedded: { records: events.slice(start, start + limit) } }));
  });
  return fetchImpl as unknown as typeof fetch;
};

const opts = (dir: string, over: Partial<BackfillOptions> = {}): BackfillOptions => ({
  from: 100,
  to: 200,
  batchSize: 2,
  resume: false,
  force: false,
  checkpointPath: path.join(dir, "cp.json"),
  ...over,
});

describe("parseBackfillArgs", () => {
  it("parses an explicit bounded range", () => {
    const o = parseBackfillArgs(["--from", "1000", "--to", "2000", "--batch-size", "50"]);
    expect(o).toMatchObject({ from: 1000, to: 2000, batchSize: 50, resume: false, force: false });
  });

  it("parses --force flag", () => {
    const o = parseBackfillArgs(["--from", "1000", "--force"]);
    expect(o.force).toBe(true);
  });

  it("defaults to genesis..head", () => {
    expect(parseBackfillArgs([])).toMatchObject({ from: "genesis", to: "head" });
  });

  it("rejects an inverted range and bad batch sizes", () => {
    expect(() => parseBackfillArgs(["--from", "20", "--to", "10"])).toThrow(/must be <=/);
    expect(() => parseBackfillArgs(["--batch-size", "500"])).toThrow(/between 1 and 200/);
    expect(() => parseBackfillArgs(["--bogus"])).toThrow(/Unknown argument/);
  });
});

describe("runBackfill", () => {
  let dir: string;
  const log = jest.fn();
  const sleep = jest.fn(async () => undefined);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "backfill-"));
    log.mockClear();
    jest.spyOn(ingester, "parseEvent").mockImplementation((e) => ({
      kind: "verified",
      holder: `G${e.paging_token}`,
      credentialType: "kyc",
      issuer: "GISSUER",
      expiry: 0,
      ledgerSequence: Number(e.ledger),
      verifiedAt: 0,
    }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("indexes only events inside the requested range", async () => {
    const { db, asDb } = makeDb();
    const events = [ev(90), ev(100), ev(150), ev(200), ev(250)];
    const res = await runBackfill(config, asDb, opts(dir), { fetchImpl: makeHorizon(1000, events), log, sleep });

    expect(res.processed).toBe(3);
    const ledgers = db.upsertClaim.mock.calls.map((c) => c[0].ledger_sequence);
    expect(ledgers).toEqual([100, 150, 200]);
  });

  it("caps the upper bound at the finality ceiling", async () => {
    const { db, asDb } = makeDb();
    const events = [ev(100), ev(195), ev(198)];
    const res = await runBackfill(config, asDb, opts(dir, { to: "head" }), { fetchImpl: makeHorizon(200, events), log, sleep });

    expect(res.to).toBe(194);
    expect(db.upsertClaim).toHaveBeenCalledTimes(1);
  });

  it("never touches the live cursor or the webhook queue", async () => {
    const { db, asDb } = makeDb();
    await runBackfill(config, asDb, opts(dir), { fetchImpl: makeHorizon(1000, [ev(120)]), log, sleep });

    expect(db.getLastLedger).not.toHaveBeenCalled();
    expect(db.setLastLedger).not.toHaveBeenCalled();
    expect(db.enqueueWebhookEvent).not.toHaveBeenCalled();
  });

  it("reports progress per batch and marks the checkpoint done", async () => {
    const { asDb } = makeDb();
    const events = [ev(100), ev(110), ev(120), ev(130), ev(140)];
    const res = await runBackfill(config, asDb, opts(dir), { fetchImpl: makeHorizon(1000, events), log, sleep });

    expect(res.batches).toBe(3);
    expect(log.mock.calls.filter((c) => String(c[0]).includes("] batch ")).length).toBe(3);
    expect(readCheckpoint(path.join(dir, "cp.json"))).toMatchObject({ done: true, processed: 5, lastLedger: 200 });
  });

  it("resumes an interrupted run without re-fetching completed batches", async () => {
    const events = [ev(100), ev(110), ev(120), ev(130), ev(140)];
    const first = makeDb();
    // Call 1 = head, call 2 = first page, call 3 fails with a non-retryable error.
    await expect(
      runBackfill(config, first.asDb, opts(dir), { fetchImpl: makeHorizon(1000, events, 3), log, sleep })
    ).rejects.toThrow(/400/);
    expect(first.db.upsertClaim).toHaveBeenCalledTimes(2);
    expect(readCheckpoint(path.join(dir, "cp.json"))).toMatchObject({ done: false, cursor: "110-0" });

    const second = makeDb();
    const res = await runBackfill(config, second.asDb, opts(dir, { resume: true }), {
      fetchImpl: makeHorizon(1000, events),
      log,
      sleep,
    });
    const ledgers = second.db.upsertClaim.mock.calls.map((c) => c[0].ledger_sequence);
    expect(ledgers).toEqual([120, 130, 140]);
    expect(res.processed).toBe(5);
  });

  it("refuses to start a new range over an unfinished checkpoint without --resume or --force", async () => {
    const events = [ev(100), ev(110), ev(120)];
    await expect(
      runBackfill(config, makeDb().asDb, opts(dir), { fetchImpl: makeHorizon(1000, events, 3), log, sleep })
    ).rejects.toThrow();
    await expect(
      runBackfill(config, makeDb().asDb, opts(dir), { fetchImpl: makeHorizon(1000, events), log, sleep })
    ).rejects.toThrow(/--resume/);
  });

  it("stamps network and contractId in checkpoint and prevents resume across different networks", async () => {
    const events = [ev(100), ev(110)];
    const db1 = makeDb();
    // Interrupt run
    await expect(
      runBackfill(config, db1.asDb, opts(dir), { fetchImpl: makeHorizon(1000, events, 3), log, sleep })
    ).rejects.toThrow();

    const cp = readCheckpoint(path.join(dir, "cp.json"));
    expect(cp?.contractId).toBe(CONTRACT);

    // Attempt resume with conflicting network configuration
    const conflictingNetConfig = {
      ...config,
      stellarNetwork: "mainnet",
    } as unknown as Config;

    await expect(
      runBackfill(conflictingNetConfig, makeDb().asDb, opts(dir, { resume: true }), {
        fetchImpl: makeHorizon(1000, events),
        log,
        sleep,
      })
    ).rejects.toThrow(/different networks/);
  });

  it("prevents resume across different contract identities", async () => {
    const events = [ev(100), ev(110)];
    const db1 = makeDb();
    await expect(
      runBackfill(config, db1.asDb, opts(dir), { fetchImpl: makeHorizon(1000, events, 3), log, sleep })
    ).rejects.toThrow();

    const conflictingContractConfig = {
      ...config,
      proofRegistryContractId: "COTHER_CONTRACT",
    } as unknown as Config;

    await expect(
      runBackfill(conflictingContractConfig, makeDb().asDb, opts(dir, { resume: true }), {
        fetchImpl: makeHorizon(1000, events),
        log,
        sleep,
      })
    ).rejects.toThrow(/different contracts/);
  });

  it("requires --force to overwrite or rewind a completed checkpoint", async () => {
    const events = [ev(100), ev(150)];
    const db1 = makeDb();
    await runBackfill(config, db1.asDb, opts(dir), { fetchImpl: makeHorizon(1000, events), log, sleep });

    // Trying to start a new range without --force must throw
    await expect(
      runBackfill(config, makeDb().asDb, opts(dir), { fetchImpl: makeHorizon(1000, events), log, sleep })
    ).rejects.toThrow(/Pass --force to overwrite or rewind/);

    // Passing --force allows replacing/rewinding
    const db2 = makeDb();
    const res = await runBackfill(config, db2.asDb, opts(dir, { force: true }), {
      fetchImpl: makeHorizon(1000, events),
      log,
      sleep,
    });
    expect(res.processed).toBe(2);
  });

  it("guarantees idempotent replays across multiple backfill runs", async () => {
    const events = [ev(100), ev(150)];
    const { db, asDb } = makeDb();

    // First backfill pass
    await runBackfill(config, asDb, opts(dir), { fetchImpl: makeHorizon(1000, events), log, sleep });
    expect(db.upsertClaim).toHaveBeenCalledTimes(2);

    // Second backfill pass with --force
    await runBackfill(config, asDb, opts(dir, { force: true }), {
      fetchImpl: makeHorizon(1000, events),
      log,
      sleep,
    });
    expect(db.upsertClaim).toHaveBeenCalledTimes(4);
  });

  it("retries transient Horizon errors before failing", async () => {
    const { asDb } = makeDb();
    let n = 0;
    const flaky = (async (input: string) => {
      const url = new URL(input);
      if (url.pathname === "/ledgers") {
        return new Response(JSON.stringify({ _embedded: { records: [{ sequence: "1000" }] } }));
      }
      n++;
      if (n === 1) return new Response("busy", { status: 503 });
      return new Response(JSON.stringify({ _embedded: { records: [ev(150)] } }));
    }) as unknown as typeof fetch;

    const res = await runBackfill(config, asDb, opts(dir), { fetchImpl: flaky, log, sleep });
    expect(res.processed).toBe(1);
    expect(sleep).toHaveBeenCalled();
  });

  it("grows the batch size on fast sparse pages (#1081)", async () => {
    const events = [ev(100), ev(2000), ev(2001), ev(2002)];
    const fetchImpl = makeHorizon(10_000, events) as unknown as jest.Mock;
    const res = await runBackfill(
      config,
      makeDb().asDb,
      opts(dir, { from: 100, to: 5000, batchSize: 2 }),
      { fetchImpl: fetchImpl as unknown as typeof fetch, log, sleep }
    );

    expect(res.processed).toBe(4);
    const limits = fetchImpl.mock.calls
      .map(([input]) => new URL(input as string))
      .filter((u) => u.pathname.includes("/events"))
      .map((u) => Number(u.searchParams.get("limit")));
    expect(limits[0]).toBe(2);
    expect(limits[1]).toBe(3);
  });

  it("shrinks the batch size on dense ledgers (#1081)", async () => {
    const events = Array.from({ length: 8 }, (_, i) => ev(100, i));
    const fetchImpl = makeHorizon(1000, events) as unknown as jest.Mock;
    const res = await runBackfill(
      config,
      makeDb().asDb,
      opts(dir, { from: 100, to: 100, batchSize: 4 }),
      { fetchImpl: fetchImpl as unknown as typeof fetch, log, sleep }
    );

    expect(res.processed).toBe(8);
    const limits = fetchImpl.mock.calls
      .map(([input]) => new URL(input as string))
      .filter((u) => u.pathname.includes("/events"))
      .map((u) => Number(u.searchParams.get("limit")));
    expect(limits.slice(0, 3)).toEqual([4, 2, 1]);
  });

  it("shrinks the batch size when RPC latency is high (#1081)", async () => {
    const events = [ev(100), ev(110), ev(120), ev(130)];
    const fetchImpl = makeHorizon(1000, events) as unknown as jest.Mock;
    const ticks = [0, 5000, 5000, 5001, 5001, 5002];
    let tick = 0;
    const now = () => ticks[Math.min(tick++, ticks.length - 1)];

    await runBackfill(
      config,
      makeDb().asDb,
      opts(dir, { from: 100, to: 200, batchSize: 4 }),
      { fetchImpl: fetchImpl as unknown as typeof fetch, log, sleep, now }
    );

    const limits = fetchImpl.mock.calls
      .map(([input]) => new URL(input as string))
      .filter((u) => u.pathname.includes("/events"))
      .map((u) => Number(u.searchParams.get("limit")));
    expect(limits[0]).toBe(4);
    expect(limits[1]).toBe(2);
  });
});

describe("AdaptiveBatchSizer (#1081)", () => {
  it("grows on fast empty/sparse samples and clamps at max", () => {
    const sizer = new AdaptiveBatchSizer(10, { maxSize: 25 });
    expect(sizer.record({ latencyMs: 100, eventCount: 0, ledgerSpan: 0 })).toBe(15);
    expect(sizer.record({ latencyMs: 100, eventCount: 1, ledgerSpan: 100 })).toBe(23);
    expect(sizer.record({ latencyMs: 100, eventCount: 0, ledgerSpan: 0 })).toBe(25);
  });

  it("shrinks on dense or slow samples and clamps at min", () => {
    const sizer = new AdaptiveBatchSizer(20, { minSize: 4 });
    expect(sizer.record({ latencyMs: 100, eventCount: 50, ledgerSpan: 10 })).toBe(10);
    expect(sizer.record({ latencyMs: 5000, eventCount: 1, ledgerSpan: 100 })).toBe(5);
    expect(sizer.record({ latencyMs: 5000, eventCount: 1, ledgerSpan: 100 })).toBe(4);
    expect(sizer.record({ latencyMs: 5000, eventCount: 1, ledgerSpan: 100 })).toBe(4);
  });

  it("keeps the size steady for normal mid-density pages", () => {
    const sizer = new AdaptiveBatchSizer(8);
    expect(sizer.record({ latencyMs: 200, eventCount: 2, ledgerSpan: 11 })).toBe(8);
  });
});
