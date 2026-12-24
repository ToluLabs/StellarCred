/**
 * Deterministic Soroban RPC mock for the frontend flow suite.
 *
 * Intercepts browser JSON-RPC calls to the testnet endpoint and answers the
 * small set of methods the app uses: latest ledger, account lookup (ledger
 * entries), simulation / preflight, transaction submission, and polling.
 * Responses are built with the real `@stellar/stellar-sdk` XDR types, so the
 * app's RPC client parses them exactly as it parses live responses.
 *
 * Covers:
 *   - post-proof preflight / submission (`submit_proof`)
 *   - issuer-status simulations (`is_valid_issuer`, `is_valid_issuer_key`)
 *   - transaction polling to a confirmed `SUCCESS`
 */

import type { Page } from "@playwright/test";
import { Keypair, SorobanDataBuilder, xdr } from "@stellar/stellar-sdk";
import { E2E_TX_HASH, E2E_WALLET } from "./fixtures";

export interface RpcMockState {
  /** JSON-RPC methods received, in order. */
  methods: string[];
  /** Base64 transaction envelopes received by `sendTransaction`. */
  sentTransactions: string[];
}

const RPC_MATCHER = /soroban-testnet\.stellar\.org/;

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "*",
  "content-type": "application/json",
};

// ── Reusable XDR fixtures ────────────────────────────────────────────────────

const HOLDER_KEYPAIR = Keypair.fromPublicKey(E2E_WALLET);

type UnionCtor<T> = new (switchValue: number) => T;
const accountEntryExt = new (xdr.AccountEntryExt as unknown as UnionCtor<xdr.AccountEntryExt>)(0);
const transactionResultExt = new (xdr.TransactionResultExt as unknown as UnionCtor<xdr.TransactionResultExt>)(0);

/** Account entry returned for `getLedgerEntries` so `getAccount` succeeds. */
const ACCOUNT_ENTRY_XDR = xdr.LedgerEntryData.account(
  new xdr.AccountEntry({
    accountId: HOLDER_KEYPAIR.xdrPublicKey(),
    balance: xdr.Int64.fromString("1000000000000"),
    seqNum: xdr.Int64.fromString("123456789"),
    numSubEntries: 0,
    inflationDest: null,
    flags: 0,
    homeDomain: "",
    thresholds: Buffer.from([1, 0, 0, 0]),
    signers: [],
    ext: accountEntryExt,
  }),
).toXDR("base64");

/** Minimal valid Soroban transaction data for successful simulation replies. */
const SIM_TRANSACTION_DATA = new SorobanDataBuilder()
  .setResourceFee("10000")
  .setResources(0, 0, 0)
  .setFootprint([], [])
  .build()
  .toXDR("base64");

/** `true` return value used by issuer-status simulations. */
const SIM_RETVAL = xdr.ScVal.scvBool(true).toXDR("base64");

function successTransactionReply(envelopeXdr: string): Record<string, unknown> {
  const envelope = xdr.TransactionEnvelope.fromXDR(envelopeXdr, "base64");
  const result = new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("100"),
    result: xdr.TransactionResultResult.txSuccess([]),
    ext: transactionResultExt,
  });
  const meta = xdr.TransactionMeta.fromXDR(Buffer.alloc(8, 0));

  return {
    status: "SUCCESS",
    ledger: 101,
    createdAt: 1700000000,
    applicationOrder: 1,
    feeBump: false,
    latestLedger: 101,
    latestLedgerCloseTime: "1700000001",
    oldestLedger: 1,
    oldestLedgerCloseTime: "1699999000",
    envelopeXdr: envelope.toXDR("base64"),
    resultXdr: result.toXDR("base64"),
    resultMetaXdr: meta.toXDR("base64"),
  };
}

function handleRpc(
  method: string | undefined,
  params: Record<string, unknown> | undefined,
  state: RpcMockState,
): unknown {
  switch (method) {
    case "getLatestLedger":
      return { id: "1", sequence: 100, protocolVersion: 22 };
    case "getHealth":
      return {
        status: "healthy",
        latestLedger: 100,
        oldestLedger: 1,
        ledgerRetentionWindow: 100,
      };
    case "getLedgerEntries": {
      const keys = (params?.keys as string[] | undefined) ?? [];
      return {
        latestLedger: 100,
        entries: keys.map((key) => ({
          key,
          xdr: ACCOUNT_ENTRY_XDR,
          lastModifiedLedgerSeq: 100,
        })),
      };
    }
    case "simulateTransaction":
      return {
        latestLedger: 100,
        minResourceFee: "12345",
        transactionData: SIM_TRANSACTION_DATA,
        results: [{ auth: [], xdr: SIM_RETVAL }],
        events: [],
      };
    case "sendTransaction": {
      const transaction = String(params?.transaction ?? "");
      state.sentTransactions.push(transaction);
      return {
        hash: E2E_TX_HASH,
        status: "PENDING",
        latestLedger: 100,
        latestLedgerCloseTime: "1700000000",
      };
    }
    case "getTransaction": {
      const last = state.sentTransactions[state.sentTransactions.length - 1];
      if (!last) {
        throw new Error("getTransaction called before sendTransaction");
      }
      return successTransactionReply(last);
    }
    default:
      throw new Error(`Mock RPC: unhandled method ${String(method)}`);
  }
}

/**
 * Install the RPC mock on `page`. Returns mutable state so tests can assert
 * which RPC methods ran and inspect the submitted transaction envelope.
 */
export async function mockSorobanRpc(page: Page): Promise<RpcMockState> {
  const state: RpcMockState = { methods: [], sentTransactions: [] };

  await page.route(RPC_MATCHER, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: CORS_HEADERS });
    }

    let message: { id?: unknown; method?: string; params?: Record<string, unknown> } =
      {};
    try {
      message = JSON.parse(request.postData() ?? "{}") as typeof message;
    } catch {
      // Keep the empty message; the error reply below makes bad payloads loud.
    }
    state.methods.push(message.method ?? "unknown");

    try {
      const result = handleRpc(message.method, message.params, state);
      return route.fulfill({
        status: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: message.id ?? null,
          result,
        }),
      });
    } catch (error) {
      return route.fulfill({
        status: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: message.id ?? null,
          error: { code: -32000, message: (error as Error).message },
        }),
      });
    }
  });

  return state;
}
