"use client";

/**
 * useProofFlow — manages the state machine for a single credential's
 * proof generation and submission lifecycle.
 *
 * Stages: idle → witness → circuit → proof → generated → preflight → readyToSign → submitting → confirmed | error
 *
 * The witness/circuit/proof stages are reported by the dedicated prover
 * worker (lib/proof-client.ts) — the whole proof runs off the main thread,
 * so this hook only translates worker progress into UI state and keeps the
 * AbortSignal that cancels the job across the worker boundary.
 *
 * No exhaustive-deps hacks: every effect dependency is explicit and minimal.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { Credential } from "../credential";

import { proveOffMainThread, type ProofStageProgress } from "../proof-client";
import { isCryptoSupported, isWebAssemblySupported } from "../browser-compatibility";
import { CircuitVersionMismatchError } from "../circuit-versions";
import { withTimeout, ProofTimeoutError } from "../proof-timeout";
import { ProofResourceError, proofDeadlineMs } from "../proof-guard";
import {
  submitProof as defaultSubmitProof,
  preflightSubmitProof,
  parseContractError,
  type ContractError,
  type FeeEstimate,
} from "../contracts";
import { credTtlSecs } from "../proof-helpers";
import { useProofTimeline } from "../useProofTimeline";
import { probeRpcHealth, type RpcIssue } from "../rpc-health";
import { useToast } from "@/components/Toast";

export type Stage =
  | "idle"
  /** Reachability check before the expensive proving step (Issue #634). */
  | "networkCheck"
  /** Degraded mode: the RPC is unreachable, so proving is deferred. */
  | "blocked"
  | "witness"
  | "circuit"
  | "proof"
  | "generated"
  | "preflight"
  | "readyToSign"
  | "submitting"
  | "confirmed"
  | "error";

export type ErrorPhase = "proving" | "preflight" | "submitting" | "timeout" | "network" | null;

export { type ProofStageProgress };

/** Custom submission function signature — injected by the page for sponsored mode. */
export type SubmitFn = (params: {
  holder: string;
  issuerId: string;
  credentialType: string;
  proof: Uint8Array;
  publicInputs: Uint8Array;
  ttlSecs: number;
  vkVersion?: number;
}) => Promise<string>;

export function useProofFlow(cred: Credential | null, submitFn: SubmitFn = defaultSubmitProof) {
  const [stage, setStage] = useState<Stage>("idle");
  const [proof, setProof] = useState<{ proof: Uint8Array; publicInputs: Uint8Array } | null>(null);
  const [txHash, setTxHash] = useState("");
  const [error, setError] = useState<ContractError | null>(null);
  const [errorPhase, setErrorPhase] = useState<ErrorPhase>(null);
  /** Estimated on-chain fee reported by the preflight simulation. */
  const [fee, setFee] = useState<FeeEstimate | null>(null);
  const [elapsed, setElapsed] = useState(0);
  /** Why proving was deferred, when the RPC endpoint is unreachable. */
  const [rpcIssue, setRpcIssue] = useState<RpcIssue | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  /** The in-flight job's controller — aborting it cancels the work in the worker. */
  const abortRef = useRef<AbortController | null>(null);
  /** Current stage progress with detailed timing information. */
  const [stageProgress, setStageProgress] = useState<ProofStageProgress | null>(null);
  const toast = useToast();
  const { addEvent } = useProofTimeline(cred);

  // User-initiated cancel: aborts the proof inside the prover worker (witness
  // fetch cancelled, backend destroyed), not just this component's view of it.
  const cancel = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  // Restart the "elapsed" clock for a new phase. Always clears the previous
  // interval first: the old two-stage flow assigned a second interval over
  // timerRef without clearing the witness one, so two intervals ticked the
  // same state for the rest of the proof.
  const startElapsedTimer = useCallback((from: number) => {
    if (timerRef.current) clearInterval(timerRef.current);
    setElapsed(0);
    timerRef.current = setInterval(() => setElapsed(Math.floor((Date.now() - from) / 1000)), 1000);
  }, []);
  const stopElapsedTimer = useCallback(() => {
    if (!timerRef.current) return;
    clearInterval(timerRef.current);
    timerRef.current = null;
  }, []);

  // Cleanup timer on unmount
  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, []);

  // ── Proof generation ───────────────────────────────────────────────────────
  // Witness generation and UltraHonk proving both run in the dedicated prover
  // worker; only progress messages come back, so the UI thread stays free to
  // repaint the progress bar and accept a cancel click.
  //
  // Degraded mode (Issue #634): proving is the expensive step, so it does not
  // start while the RPC endpoint is unreachable — a proof produced now would
  // only fail at preflight. The flow parks in `blocked`, tells the holder the
  // network (not their credential) is the problem, and offers an explicit
  // override in case they know the node came back.
  const runProving = useCallback(
    (controller: AbortController) => {
      const { signal } = controller;
      if (!cred) return;

      if (!isWebAssemblySupported()) {
        const errorMsg =
          "WebAssembly is not supported in this browser. Zero-knowledge proof generation requires WebAssembly. Please switch to a supported browser (Chrome, Firefox, Safari, Edge) or use Preview Mode.";
        setError({
          friendly: errorMsg,
          code: null,
          raw: "UnsupportedCapability: WebAssembly unavailable",
        });
        setErrorPhase("proving");
        setStage("error");
        toast.error("Browser capability missing: WebAssembly is required for proof generation.");
        return;
      }
      if (!isCryptoSupported()) {
        const errorMsg =
          "WebCrypto is not supported in this browser. Cryptographic proof generation requires secure random number generation. Please switch to a modern browser or use HTTPS.";
        setError({
          friendly: errorMsg,
          code: null,
          raw: "UnsupportedCapability: WebCrypto unavailable",
        });
        setErrorPhase("proving");
        setStage("error");
        toast.error("Browser capability missing: WebCrypto is required for proof generation.");
        return;
      }

      setRpcIssue(null);
      // The worker's first non-witness progress message also restarts the
      // elapsed clock, matching the previous flow's per-stage timing.
      let provingStarted = false;

      toast.info(`Generating proof for ${cred.title}…`);

      (async () => {
        try {
          setStage("witness");
          startElapsedTimer(Date.now());

          // withTimeout keeps the deadline on this side of the boundary: when it
          // fires it aborts the signal, which cancels the worker's job, and the
          // rejection is surfaced as ProofTimeoutError.
          const result = await withTimeout(
            (sig) =>
              proveOffMainThread(
                {
                  credentialType: cred.type,
                  credential: cred as unknown as Record<string, unknown>,
                },
                {
                  signal: sig,
                  onProgress: (workerStage) => {
                    if (sig.aborted) return;
                    if (workerStage !== "witness" && !provingStarted) {
                      provingStarted = true;
                      startElapsedTimer(Date.now());
                    }
                    setStage(workerStage);
                  },
                  onStageProgress: (progress) => {
                    if (sig.aborted) return;
                    setStageProgress(progress);
                  },
                },
              ),
            // The deadline comes from the request's resource guard, not a fixed
            // constant: an aggregate job (two credentials in one proof) is
            // allowed longer, and every deadline is clamped to the hard ceiling
            // in PROOF_RESOURCE_LIMITS (issue #943).
            {
              signal,
              timeoutMs: proofDeadlineMs({
                credentialType: cred.type,
                credential: cred as unknown as Record<string, unknown>,
              }),
            },
          );
          if (signal.aborted) return;

          setProof(result);
          setStage("generated");
          setStageProgress(null);
          addEvent("generated");
          toast.success(`Proof generated for ${cred.title}`);
        } catch (e) {
          if (signal.aborted) return;
          // ProofTimeoutError gets a distinct user-visible message — half the
          // point is that stalled provers fail visibly, not as a generic error.
          if (e instanceof ProofTimeoutError) {
            setError({
              code: null,
              friendly:
                "Proof generation timed out. The prover took too long — this can happen on slow devices or with large circuits. Please try again.",
              raw: e.message,
            });
            setErrorPhase("timeout");
            setStage("error");
            setStageProgress(null);
            toast.error("Proof timed out — please try again.");
            return;
          }
          // An oversized request (#943) never reached the prover: the guard
          // refused it up front. Its message names the limit and what to do, so
          // surface it as-is rather than wrapping it in "proof generation failed".
          if (e instanceof ProofResourceError) {
            setError({ code: null, friendly: e.friendly, raw: e.message });
            setErrorPhase("proving");
            setStage("error");
            setStageProgress(null);
            toast.error(e.friendly);
            return;
          }
          // A circuit-version mismatch (#633) is not a prover failure and retrying
          // will never help, so it gets the message as-is rather than the generic
          // "proof generation failed" wrapper — the explanation already names both
          // versions and what the holder should do about it.
          if (e instanceof CircuitVersionMismatchError) {
            setError({ code: null, friendly: e.message, raw: e.message });
            setErrorPhase("proving");
            setStage("error");
            setStageProgress(null);
            toast.error("This credential can’t be proven by the current circuit.");
            return;
          }
          const parsed = parseContractError((e as Error).message);
          setError(parsed);
          setErrorPhase("proving");
          setStage("error");
          setStageProgress(null);
          toast.error(`Proof generation failed: ${parsed.friendly}`);
        } finally {
          // Always clean up: the timer. The abort controller stays referenced by
          // cancel() until the next run replaces it.
          stopElapsedTimer();
        }
      })();
    },
    [cred, addEvent, toast, startElapsedTimer, stopElapsedTimer],
  );

  // Fires when `cred` changes: reset, confirm the network, then prove.
  useEffect(() => {
    if (!cred) return;

    const controller = new AbortController();
    abortRef.current = controller;
    const { signal } = controller;

    setStage("networkCheck");
    setProof(null);
    setTxHash("");
    setError(null);
    setErrorPhase(null);
    setFee(null);
    setRpcIssue(null);
    setStageProgress(null);

    void (async () => {
      const issue = await probeRpcHealth();
      if (signal.aborted) return;
      if (issue) {
        setRpcIssue(issue);
        setError({
          code: null,
          friendly: `${issue.message} Proof generation was deferred: the proof would cost you the proving step and then fail at submission.`,
          raw: issue.message,
        });
        setErrorPhase("network");
        setStage("blocked");
        return;
      }
      runProving(controller);
    })();

    return () => {
      // Unmounting (or switching credential) cancels the in-flight job in the
      // worker, not just this component's view of it.
      controller.abort();
      abortRef.current = null;
      stopElapsedTimer();
      setStageProgress(null);
    };
  }, [cred, runProving, stopElapsedTimer]);

  /** Prove anyway, without re-checking the network. */
  const proceedAnyway = useCallback(() => {
    const controller = abortRef.current ?? new AbortController();
    abortRef.current = controller;
    runProving(controller);
  }, [runProving]);

  /** Re-check the network from the blocked stage and prove if it recovered. */
  const retryNetworkCheck = useCallback(async () => {
    const issue = await probeRpcHealth();
    if (issue) {
      setRpcIssue(issue);
      return;
    }
    proceedAnyway();
  }, [proceedAnyway]);

  // ── Preflight simulation ─────────────────────────────────────────────────
  // Runs a Soroban preflight so a doomed submission is caught before the
  // wallet signature is requested. On success, surfaces the fee estimate.

  const onPreflight = useCallback(
    async (holder: string) => {
      if (!proof || !cred) return;
      setError(null);
      setErrorPhase(null);
      setFee(null);
      setStage("preflight");
      addEvent("preflight");
      try {
        const preflight = await preflightSubmitProof({
          holder,
          issuerId: cred.issuerId,
          credentialType: cred.type,
          proof: proof.proof,
          publicInputs: proof.publicInputs,
          ttlSecs: credTtlSecs(cred),
        });
        if (!preflight.ok) {
          setError(preflight.error);
          setErrorPhase("preflight");
          setStage("error");
          toast.error(`Submission blocked — ${preflight.error.friendly}`);
          return;
        }
        setFee(preflight.fee);
        setStage("readyToSign");
      } catch (e) {
        const parsed = parseContractError((e as Error).message);
        setError(parsed);
        setErrorPhase("preflight");
        setStage("error");
        toast.error(`Preflight simulation failed: ${parsed.friendly}`);
      }
    },
    [proof, cred, addEvent, toast],
  );

  // ── Sign and submit ─────────────────────────────────────────────────────
  // Only reached after the preflight simulation succeeded (or user override).

  const doSignAndSubmit = useCallback(
    async (holder: string, networkMismatch: boolean) => {
      if (!proof || !cred || networkMismatch) return;
      setStage("submitting");
      addEvent("submitted");
      toast.info(`Submitting proof for ${cred.title} to Stellar…`);
      try {
        const hash = await submitFn({
          holder,
          issuerId: cred.issuerId,
          credentialType: cred.type,
          proof: proof.proof,
          publicInputs: proof.publicInputs,
          ttlSecs: credTtlSecs(cred),
        });
        setTxHash(hash);
        setStage("confirmed");
        addEvent("verified", { txHash: hash });
        toast.success(`Proof confirmed on-chain for ${cred.title}`, { txHash: hash });
        return hash;
      } catch (e) {
        const parsed = parseContractError((e as Error).message);
        setError(parsed);
        setErrorPhase("submitting");
        setStage("error");
        toast.error(`Submission failed: ${parsed.friendly}`);
        return null;
      }
    },
    [proof, cred, submitFn, addEvent, toast],
  );

  // ── Combined: preflight → sign ───────────────────────────────────────────
  // Convenience for the "Submit to Stellar" button (before preflight is run).

  const onSubmit = useCallback(
    async (holder: string, _networkMismatch: boolean) => {
      await onPreflight(holder);
    },
    [onPreflight],
  );

  // Retry submission without re-proving when the proof already exists.

  const onRetrySubmit = useCallback(
    async (holder: string, networkMismatch: boolean) => {
      setError(null);
      setErrorPhase(null);
      if (fee) {
        // Already passed preflight; skip straight to signing.
        return doSignAndSubmit(holder, networkMismatch);
      }
      // No fee cached; run preflight then sign.
      await onPreflight(holder);
    },
    [fee, doSignAndSubmit, onPreflight],
  );

  const reset = useCallback(() => {
    setStage("idle");
    setProof(null);
    setTxHash("");
    setError(null);
    setErrorPhase(null);
    setFee(null);
    setElapsed(0);
    setRpcIssue(null);
  }, []);

  return {
    stage,
    proof,
    txHash,
    error,
    errorPhase,
    fee,
    elapsed,
    stageProgress,
    /** Set while the network is unreachable and proving is deferred. */
    rpcIssue,
    /** True while the pre-proving reachability check is in flight. */
    checkingNetwork: stage === "networkCheck",
    proceedAnyway,
    retryNetworkCheck,
    onSubmit,
    onPreflight,
    doSignAndSubmit,
    onRetrySubmit,
    cancel,
    reset,
  };
}
