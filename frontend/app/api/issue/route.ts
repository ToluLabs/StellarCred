import { NextRequest, NextResponse } from "next/server";
import { previewCredential, type CredentialType } from "@stellarcred/issuer";
import { bodyErrorResponse } from "@/lib/request-limits";
import { logger, stripSensitiveFields, resolveRequestId } from "@/lib/logger";
import { recordIssuance } from "@/lib/metrics";
import {
  completedIdempotencyRecord,
  idempotencyGetAsync,
  idempotencySetAsync,
  idempotencyInFlightBegin,
  idempotencyInFlightSettle,
  idempotencyInFlightFail,
  isValidIdempotencyKey,
  MAX_KEY_LENGTH_BYTES,
  personaPendingIdempotencyRecord,
  type IdempotencyRecord,
} from "@/lib/idempotency";
import {
  normalizeIssueRequest,
  parseIssueBody,
  resolveIssuerClient,
  validateIssueRequest,
  validateIssuerRegistration,
  type ValidationFailure,
} from "./handlers/validate";
import { enforceIpRateLimit, enforceWalletRateLimit } from "./handlers/rateLimit";
import { runIssuanceFlow } from "./handlers/issuanceFlow";
import { authenticateTenant, authErrorResponse } from "@/app/api/_middleware";
import { classifyVerificationError, verificationErrorFromApi } from "@/packages/sdk/src/errors";

/**
 * POST /api/issue — thin dispatcher.
 *
 * The work is split into focused modules so this file only sequences it:
 *
 *   ../_middleware.ts         tenant authentication (shared auth guard)
 *   handlers/validate.ts      parsing, normalisation, field, tenant and
 *                             issuer-registry checks
 *   handlers/rateLimit.ts     the per-IP and per-wallet limits
 *   handlers/issuanceFlow.ts  Persona, Plaid, signing, deployment/circuit stamps
 *
 * What stays here is request lifecycle: the idempotency cache (lookup, replay,
 * single-flight join, write-back), the ordering of those steps, and turning an
 * outcome into a response with `x-request-id` on it.
 */
export async function POST(req: NextRequest) {
  const requestId = resolveRequestId(req.headers.get("x-request-id"));

  // ── Idempotency-Key support ────────────────────────────────────────────────
  const rawKey = req.headers.get("Idempotency-Key")?.trim() || undefined;
  const idempotencyKey = rawKey && isValidIdempotencyKey(rawKey) ? rawKey : undefined;
  if (rawKey && !idempotencyKey) {
    logger.warn(
      stripSensitiveFields({
        event: "idempotency_key_rejected",
        requestId,
        reason:
          new TextEncoder().encode(rawKey).length > MAX_KEY_LENGTH_BYTES ? "too_long" : "invalid",
      }),
    );
  }

  if (idempotencyKey) {
    while (true) {
      const record = await idempotencyGetAsync(idempotencyKey);
      if (record) {
        logger.info(stripSensitiveFields({ event: "idempotency_hit", requestId }));
        return replayIdempotencyRecord(record, requestId);
      }

      const inFlight = idempotencyInFlightBegin(idempotencyKey);
      if (!inFlight) break;

      logger.info(stripSensitiveFields({ event: "idempotency_inflight_hit", requestId }));
      try {
        return replayIdempotencyRecord(await inFlight, requestId);
      } catch {
        // A failed leader releases the slot. Rejoining prevents simultaneous
        // retries from all becoming leaders.
      }
    }
  }

  // Per-IP limit runs before the body is read, and before the idempotency
  // cache, so a throttled IP never gets its 429 stored and replayed.
  const ipLimited = enforceIpRateLimit(req, requestId);
  if (ipLimited) {
    if (idempotencyKey) {
      idempotencyInFlightFail(idempotencyKey, new Error("rate limited"));
    }
    return ipLimited;
  }

  try {
    return await executeRequest(req, requestId, idempotencyKey);
  } catch (e) {
    if (idempotencyKey) idempotencyInFlightFail(idempotencyKey, e);
    throw e;
  }
}

/** A replay never re-sends credential material: only the Persona redirect is
 * reproducible, because it is just a URL the holder must still complete. */
function replayIdempotencyRecord(record: IdempotencyRecord, requestId: string): NextResponse {
  const headers = new Headers({
    "x-request-id": requestId,
    "X-Idempotent": "true",
  });

  if (record.kind === "persona_pending") {
    return NextResponse.json(
      {
        needsPersona: true,
        personaUrl: record.personaUrl,
        inquiryId: record.inquiryId,
      },
      { status: 202, headers },
    );
  }

  headers.set("X-Idempotency-Replay", "redacted");
  return NextResponse.json(
    {
      code: "IDEMPOTENCY_RESPONSE_REDACTED",
      error: "This Idempotency-Key already completed; credential data is not retained for replay.",
    },
    { status: 409, headers },
  );
}

/** Render a validation verdict as a typed, non-echoing error response. */
function failureResponse(failure: ValidationFailure): NextResponse {
  const error = verificationErrorFromApi(failure.status, {
    code: failure.code,
    error: failure.error,
  });
  return NextResponse.json(
    {
      error: failure.code === undefined ? error.message : failure.error,
      code: error.code,
      category: error.category,
      retryable: error.retryable,
    },
    { status: failure.status },
  );
}

async function executeRequest(
  req: NextRequest,
  requestId: string,
  idempotencyKey: string | undefined,
) {
  const startTime = Date.now();
  let outcome: "success" | "failure" = "failure";
  let credentialTypes: string[] = [];

  // Tenant authentication comes first: a request that cannot prove which
  // tenant it belongs to must not have its body read or cached.
  const tenantRes = await authenticateTenant(req);
  if (!tenantRes.ok) {
    if (idempotencyKey) {
      idempotencyInFlightFail(idempotencyKey, new Error(tenantRes.error));
    }
    return authErrorResponse(tenantRes, requestId);
  }
  const tenant = tenantRes.value;

  // A body that cannot be read or parsed is answered directly: it is not a
  // verdict on an issuance request, so it is neither cached nor logged as one.
  const parsed = await parseIssueBody(req);
  if (!parsed.ok) {
    if (idempotencyKey) {
      idempotencyInFlightFail(idempotencyKey, new Error("invalid request body"));
    }
    const res = bodyErrorResponse(parsed.error);
    res.headers.set("x-request-id", requestId);
    return res;
  }

  const request = normalizeIssueRequest(parsed.body, tenant);
  const walletAddress = request.holder;
  const issuerId = request.issuerId;

  const sendResponse = async (response: NextResponse, record?: IdempotencyRecord) => {
    const durationMs = Date.now() - startTime;
    response.headers.set("x-request-id", requestId);

    if (idempotencyKey) {
      try {
        // Only outcomes that can be replayed without retaining credential
        // material are cached: a 200 stores a hash, a Persona redirect stores
        // the inquiry URL. Everything else releases the in-flight slot.
        const completedRecord =
          record ??
          (response.status === 200
            ? completedIdempotencyRecord(response.status, await response.clone().text())
            : undefined);
        if (completedRecord) {
          await idempotencySetAsync(idempotencyKey, completedRecord);
          idempotencyInFlightSettle(idempotencyKey, completedRecord);
        } else {
          idempotencyInFlightFail(
            idempotencyKey,
            new Error("request did not complete an idempotent operation"),
          );
        }
      } catch (e) {
        idempotencyInFlightFail(idempotencyKey, e);
      }
    }

    for (const type of credentialTypes) {
      logger.info(
        stripSensitiveFields({
          event: "response_sent",
          credentialType: type,
          issuerId,
          walletAddress,
          outcome,
          durationMs,
          requestId,
        }),
      );
      // Record metrics for every completed issuance request.
      recordIssuance(type || "unknown", outcome === "success" ? "success" : "failure", durationMs);
    }
    // If no credential types were parsed yet (early rejection), record once.
    if (credentialTypes.length === 0) {
      recordIssuance("unknown", "invalid_request", durationMs);
    }
    return response;
  };

  // ── Per-wallet rate limit ────────────────────────────────────────────────
  if (walletAddress) {
    const walletLimited = enforceWalletRateLimit(walletAddress, requestId);
    if (walletLimited) return sendResponse(walletLimited);
  }

  // `credentialTypes` is set only once the request is past the wallet limit,
  // so a throttled wallet still produces no `response_sent` lines.
  credentialTypes = request.credentialTypes;

  const validated = validateIssueRequest(request, requestId, tenant);
  if (!validated.ok) return sendResponse(failureResponse(validated.failure));

  if (validated.request.preview === true) {
    try {
      const attributeKeysByType: Record<string, readonly string[]> = {
        age: ["date_of_birth"],
        income: ["income"],
        jurisdiction: ["country_code"],
        funds: ["balance"],
        accreditation: ["net_worth"],
        employment: ["seniority"],
      };
      const previews = await Promise.all(
        Array.from(new Set(validated.request.credentialTypes), (type) =>
          previewCredential({
            type: type as CredentialType,
            holder: validated.request.holder,
            issuerId: validated.request.issuerId,
            issuerName: validated.request.issuerName,
            expiry: validated.request.expiry,
            attribute:
              type === "kyc"
                ? validated.request.attributes
                : Object.fromEntries(
                    Object.entries(validated.request.attributes).filter(([key]) =>
                      (attributeKeysByType[type] ?? []).includes(key),
                    ),
                  ),
            claimParams: validated.request.claimParams,
          }),
        ),
      );
      outcome = "success";
      return sendResponse(NextResponse.json({ preview: true, credentials: previews }));
    } catch (e) {
      const error = classifyVerificationError(e, {
        fallbackCategory: "invalid_input",
        fallbackCode: "invalid_credential",
      });
      return sendResponse(
        NextResponse.json(
          {
            error: error.message,
            code: error.code,
            category: error.category,
            retryable: error.retryable,
          },
          { status: error.httpStatus ?? 400 },
        ),
      );
    }
  }

  const issuerClient = await resolveIssuerClient(tenant);
  const registrationFailure = await validateIssuerRegistration(
    validated.request.issuerId,
    issuerClient,
  );
  if (registrationFailure) {
    return sendResponse(failureResponse(registrationFailure));
  }

  const result = await runIssuanceFlow(validated.request, {
    requestId,
    origin: req.nextUrl.origin,
    issuerClient,
  });

  switch (result.kind) {
    case "persona":
      return sendResponse(
        NextResponse.json(
          {
            needsPersona: true,
            personaUrl: result.personaUrl,
            inquiryId: result.inquiryId,
          },
          { status: 202 },
        ),
        personaPendingIdempotencyRecord(result.inquiryId, result.personaUrl),
      );
    case "issued":
      outcome = "success";
      return sendResponse(NextResponse.json({ credentials: result.credentials }));
    case "error":
      return sendResponse(NextResponse.json(result.body, { status: result.status }));
  }
}
