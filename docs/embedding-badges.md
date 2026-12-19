# Embedding Verification Badges

Guide for partner dApps and web applications linking to or rendering a read-only `StellarCred` verification badge via `/badge`.

## Read-Only Verification Semantics

A `/badge` view or embed is strictly **read-only** and informational:

- Displaying a badge proves only that a public query resolved a credential state at fetch or render time; it does **not** authenticate a session or prove wallet ownership.
- Treat badge status as a UI hint, never as an authorization boundary for protected APIs, treasuries, or privileged actions.
- For server-side gating and replay-protected wallet proof, use the canonical challenge-and-verification flow documented in `examples/canonical-integration/README.md`.

## URL Structure

Point links or embeds to the StellarCred `/badge` route with explicit query parameters for the target address and claim:

```text
[https://stellarcred.xyz/badge?address=](https://stellarcred.xyz/badge?address=)<G_PUBLIC_KEY>&claim=<claim_type>