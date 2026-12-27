# Tenant, audit, and secret-memory controls

Hosted issuer deployments must carry tenant context through every repository
operation and enforce it again at the database boundary with PostgreSQL row
level security. Administrative mutations are append-only audit events containing
the actor, timestamp, request metadata, and a redacted change summary; never
store credentials, tokens, private keys, or raw provider payloads.

Proof and signing code must clear mutable witness and key buffers in a `finally`
path immediately after use (`Uint8Array.fill(0)` in browser code and an explicit
zeroizing buffer in native code). Strings and immutable WASM values cannot be
reliably scrubbed, so they must not be used for secret material when a mutable
buffer is available.
