"use client";

import { useEffect, useState } from "react";
import { Modal } from "./Modal";
import { toQrDataUrl } from "@/lib/qr";
import {
  createReceiverSession,
  createSenderEncryptedPayload,
  receiveEncryptedCredential,
  QrTransferProtocolError,
  type QrReceiverSession,
  type QrSenderResult,
} from "@/lib/qr-ephemeral-transfer";
import type { Credential } from "@/lib/credential";

interface QrEphemeralTransferModalProps {
  mode: "send" | "receive";
  credential?: Credential;
  onImported?: (credential: Credential) => void;
  onClose: () => void;
}

/**
 * Interactive peer-to-peer ephemeral ECDH QR credential transfer modal (#1092).
 *
 * - Receiver mode: generates a single-use P-256 ephemeral Offer QR, then
 *   accepts the Sender's encrypted Payload QR and displays the 6-digit SAS code.
 * - Sender mode: accepts the Receiver's Offer QR, encrypts the credential with
 *   a fresh ephemeral ECDH session key, and renders the encrypted Payload QR
 *   alongside the 6-digit SAS verification code.
 */
export function QrEphemeralTransferModal({
  mode,
  credential,
  onImported,
  onClose,
}: QrEphemeralTransferModalProps) {
  const [session, setSession] = useState<QrReceiverSession | null>(null);
  const [offerQrImg, setOfferQrImg] = useState<string | null>(null);
  const [offerInput, setOfferInput] = useState("");
  const [payloadInput, setPayloadInput] = useState("");
  const [senderResult, setSenderResult] = useState<QrSenderResult | null>(null);
  const [payloadQrImg, setPayloadQrImg] = useState<string | null>(null);
  const [verifiedSas, setVerifiedSas] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (mode !== "receive") return;
    let cancelled = false;

    async function initReceiver() {
      try {
        const s = await createReceiverSession();
        const img = await toQrDataUrl(s.offerUri);
        if (!cancelled) {
          setSession(s);
          setOfferQrImg(img);
        }
      } catch {
        if (!cancelled) setError("Could not initialize ephemeral key exchange session.");
      }
    }

    void initReceiver();
    return () => {
      cancelled = true;
    };
  }, [mode]);

  async function handleEncryptForReceiver() {
    if (!credential) return;
    setBusy(true);
    setError("");
    try {
      const res = await createSenderEncryptedPayload(offerInput, credential);
      const img = await toQrDataUrl(res.payloadUri);
      setSenderResult(res);
      setPayloadQrImg(img);
    } catch (err) {
      setError(
        err instanceof QrTransferProtocolError
          ? err.message
          : "Could not encrypt credential for the scanned offer.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleDecryptPayload() {
    if (!session) return;
    setBusy(true);
    setError("");
    try {
      const res = await receiveEncryptedCredential(session, payloadInput);
      setVerifiedSas(res.sasCode);
      onImported?.(res.credential);
    } catch (err) {
      setError(
        err instanceof QrTransferProtocolError
          ? err.message
          : "Could not decrypt the incoming transfer payload.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={mode === "send" ? "Ephemeral QR Transfer (Send)" : "Ephemeral QR Transfer (Receive)"}
      onClose={onClose}
    >
      {mode === "send" ? (
        senderResult && payloadQrImg ? (
          <div>
            <p className="faint" style={{ fontSize: "0.8125rem", marginBottom: "0.75rem" }}>
              Scan this encrypted QR code on the receiving device. Confirm both devices show the
              same 6-digit verification code:
            </p>
            <div
              data-testid="ephemeral-sas-code"
              style={{
                fontFamily: "monospace",
                fontSize: "1.5rem",
                fontWeight: 700,
                letterSpacing: "0.2em",
                textAlign: "center",
                marginBottom: "0.75rem",
              }}
            >
              {senderResult.sasCode}
            </div>
            <div style={{ display: "flex", justifyContent: "center", marginBottom: "0.75rem" }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={payloadQrImg}
                alt="Encrypted credential transfer QR code"
                width={260}
                height={260}
              />
            </div>
          </div>
        ) : (
          <div>
            <p className="faint" style={{ fontSize: "0.8125rem", marginBottom: "0.75rem" }}>
              Paste or scan the receiving device&rsquo;s ephemeral offer URI to encrypt{" "}
              <strong style={{ color: "var(--text)" }}>{credential?.title ?? "credential"}</strong>{" "}
              with a single-use P-256 ECDH session key.
            </p>
            <label htmlFor="ephemeral-offer-uri" className="field-label">
              Receiver Offer URI
            </label>
            <input
              id="ephemeral-offer-uri"
              type="text"
              value={offerInput}
              onChange={(e) => setOfferInput(e.target.value)}
              placeholder="stellarcred://qr-ecdh/v1/offer?..."
              autoFocus
            />
            {error && (
              <p
                role="alert"
                style={{ color: "var(--danger)", fontSize: "0.8125rem", marginTop: "0.6rem" }}
              >
                {error}
              </p>
            )}
            <button
              className="btn btn-primary"
              style={{ width: "100%", marginTop: "1rem" }}
              onClick={handleEncryptForReceiver}
              disabled={busy || !offerInput.trim() || !credential}
            >
              {busy ? "Deriving session key…" : "Encrypt & Generate QR"}
            </button>
          </div>
        )
      ) : (
        <div>
          <p className="faint" style={{ fontSize: "0.8125rem", marginBottom: "0.75rem" }}>
            1. Have the sending device scan this ephemeral session offer QR. 2. Paste or scan the
            encrypted payload URI returned by the sender.
          </p>
          {offerQrImg && (
            <div style={{ display: "flex", justifyContent: "center", marginBottom: "0.75rem" }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={offerQrImg}
                alt="Ephemeral receiver offer QR code"
                width={220}
                height={220}
              />
            </div>
          )}
          <label htmlFor="ephemeral-payload-uri" className="field-label">
            Sender Encrypted Payload URI
          </label>
          <input
            id="ephemeral-payload-uri"
            type="text"
            value={payloadInput}
            onChange={(e) => setPayloadInput(e.target.value)}
            placeholder="stellarcred://qr-ecdh/v1/payload?..."
          />
          {verifiedSas && (
            <p style={{ fontSize: "0.8125rem", marginTop: "0.6rem" }}>
              Verified session code: <strong data-testid="receiver-sas-code">{verifiedSas}</strong>
            </p>
          )}
          {error && (
            <p
              role="alert"
              style={{ color: "var(--danger)", fontSize: "0.8125rem", marginTop: "0.6rem" }}
            >
              {error}
            </p>
          )}
          <button
            className="btn btn-primary"
            style={{ width: "100%", marginTop: "1rem" }}
            onClick={handleDecryptPayload}
            disabled={busy || !payloadInput.trim() || !session}
          >
            {busy ? "Decrypting…" : "Decrypt & Import Credential"}
          </button>
        </div>
      )}
    </Modal>
  );
}
