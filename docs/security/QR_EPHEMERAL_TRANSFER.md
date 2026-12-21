# Ephemeral ECDH Key Exchange Protocol for QR Credential Transfer (#1092)

This specification defines StellarCred's peer-to-peer ephemeral key exchange protocol for transferring credentials between devices over dynamic QR codes without exposing plaintext credential attributes to nearby cameras or shoulder-surfers.

## 1. Protocol Flow

```mermaid
sequenceDiagram
    participant R as Receiver Device
    participant S as Sender Device
    R->>R: Generate ephemeral P-256 keypair (rPriv, rPub) + 16B sessionId + TTL
    R->>S: QR 1 (Offer): stellarcred://qr-ecdh/v1/offer?s=sessionId&pk=rPub&exp=ts
    S->>S: Validate expiry & rPub; generate ephemeral P-256 keypair (sPriv, sPub)
    S->>S: shared = ECDH(sPriv, rPub)
    S->>S: (aesKey, sasCode) = HKDF-SHA256(shared, salt=sessionId, info=transcript)
    S->>S: ct = AES-256-GCM(aesKey, iv, filterCredentialForExport(cred), AAD=transcript)
    S->>R: QR 2 (Payload): stellarcred://qr-ecdh/v1/payload?s=sessionId&pk=sPub&iv=iv&ct=ct
    R->>R: Verify TTL, single-use, sessionId match; derive (aesKey, sasCode)
    R->>R: Decrypt & validate Credential; mark session consumed
    Note over R,S: Both users visually confirm matching 6-digit SAS code
```

## 2. Wire Format

### Offer QR (`stellarcred://qr-ecdh/v1/offer`)
| Query Parameter | Encoding | Description |
|-----------------|----------|-------------|
| `s` | base64url (16 bytes) | Random per-session identifier |
| `pk` | base64url (65 bytes) | Uncompressed NIST P-256 ephemeral public key (`0x04 \|\| x \|\| y`) |
| `exp` | decimal Unix ms | Hard expiration timestamp (default TTL: 2 minutes, max: 10 minutes) |

### Payload QR (`stellarcred://qr-ecdh/v1/payload`)
| Query Parameter | Encoding | Description |
|-----------------|----------|-------------|
| `s` | base64url (16 bytes) | Must match Offer `sessionId` |
| `pk` | base64url (65 bytes) | Sender's uncompressed NIST P-256 ephemeral public key |
| `iv` | base64url (12 bytes) | Fresh random AES-256-GCM nonce |
| `ct` | base64url | AES-256-GCM ciphertext + 16-byte authentication tag |

## 3. Key Derivation & AAD Binding

- **ECDH**: NIST P-256 via WebCrypto (`crypto.subtle.deriveBits`), using non-extractable ephemeral private keys.
- **HKDF-SHA-256**:
  - `salt`: raw 16-byte `sessionId`
  - `keyInfo`: `"stellarcred-qr-ecdh-v1-key:" || senderPub || receiverPub` → 256-bit `AES-GCM` key
  - `sasInfo`: `"stellarcred-qr-ecdh-v1-sas:" || senderPub || receiverPub` → 32 bits mod `1_000_000` (6-digit SAS)
- **AAD**: `"qr-ecdh/v1:" || sessionIdBytes || senderPub || receiverPub`

## 4. Security Properties

- **Confidentiality against visual interception**: Both QR codes contain only ephemeral public keys and authenticated ciphertext.
- **Forward secrecy**: Ephemeral private keys are non-extractable and discarded immediately after the single-use handshake.
- **MITM detection**: Any active attacker substituting public keys alters the transcript and produces a mismatched 6-digit SAS code.
- **Replay protection**: Sessions are marked `consumed = true` immediately upon decryption and rejected past `expiresAt`.

## 5. Implementation & Tests

- Protocol module: `frontend/lib/qr-ephemeral-transfer.ts`
- Modal UI component: `frontend/components/QrEphemeralTransferModal.tsx`
- Unit & integration tests: `frontend/lib/__tests__/qr-ephemeral-transfer.test.ts`
