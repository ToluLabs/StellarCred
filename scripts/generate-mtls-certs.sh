#!/usr/bin/env bash
# generate-mtls-certs.sh — Generate a private CA, PostgreSQL server certificate,
# and indexer client certificate for mutual TLS (mTLS) (#1097).
#
# Usage:
#   bash scripts/generate-mtls-certs.sh [OUTPUT_DIR] [DB_ROLE] [SERVER_HOST]
#
# Defaults:
#   OUTPUT_DIR=./certs/mtls
#   DB_ROLE=indexer
#   SERVER_HOST=postgres

set -euo pipefail

OUT_DIR="${1:-./certs/mtls}"
DB_ROLE="${2:-indexer}"
SERVER_HOST="${3:-postgres}"
DAYS="${MTLS_CERT_DAYS:-365}"

mkdir -p "$OUT_DIR"
chmod 700 "$OUT_DIR"

echo "==> Generating mTLS certificates in $OUT_DIR (role=$DB_ROLE, host=$SERVER_HOST, days=$DAYS)"

# 1. Internal Certificate Authority (CA)
openssl genrsa -out "$OUT_DIR/ca.key" 4096
openssl req -x509 -new -nodes \
  -key "$OUT_DIR/ca.key" \
  -sha256 -days "$DAYS" \
  -subj "/CN=StellarCred-Internal-DB-CA" \
  -out "$OUT_DIR/ca.crt"

# 2. PostgreSQL server key & CSR with Subject Alternative Names (SAN)
cat > "$OUT_DIR/server.ext" <<EOF
authorityKeyIdentifier=keyid,issuer
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:${SERVER_HOST},DNS:localhost,IP:127.0.0.1
EOF

openssl genrsa -out "$OUT_DIR/server.key" 2048
openssl req -new \
  -key "$OUT_DIR/server.key" \
  -subj "/CN=${SERVER_HOST}" \
  -out "$OUT_DIR/server.csr"

openssl x509 -req \
  -in "$OUT_DIR/server.csr" \
  -CA "$OUT_DIR/ca.crt" \
  -CAkey "$OUT_DIR/ca.key" \
  -CAcreateserial \
  -out "$OUT_DIR/server.crt" \
  -days "$DAYS" -sha256 \
  -extfile "$OUT_DIR/server.ext"

# 3. Indexer client key & CSR (CN MUST match the PostgreSQL role for clientcert=verify-full)
cat > "$OUT_DIR/client.ext" <<EOF
authorityKeyIdentifier=keyid,issuer
basicConstraints=CA:FALSE
keyUsage=digitalSignature
extendedKeyUsage=clientAuth
EOF

openssl genrsa -out "$OUT_DIR/indexer.key" 2048
openssl req -new \
  -key "$OUT_DIR/indexer.key" \
  -subj "/CN=${DB_ROLE}" \
  -out "$OUT_DIR/indexer.csr"

openssl x509 -req \
  -in "$OUT_DIR/indexer.csr" \
  -CA "$OUT_DIR/ca.crt" \
  -CAkey "$OUT_DIR/ca.key" \
  -CAcreateserial \
  -out "$OUT_DIR/indexer.crt" \
  -days "$DAYS" -sha256 \
  -extfile "$OUT_DIR/client.ext"

# Clean up temporary CSR/ext files
rm -f "$OUT_DIR/server.csr" "$OUT_DIR/server.ext" "$OUT_DIR/indexer.csr" "$OUT_DIR/client.ext" "$OUT_DIR/ca.srl"

# Restrict private key permissions (PostgreSQL refuses keys readable by group/other)
chmod 600 "$OUT_DIR/ca.key" "$OUT_DIR/server.key" "$OUT_DIR/indexer.key"
chmod 644 "$OUT_DIR/ca.crt" "$OUT_DIR/server.crt" "$OUT_DIR/indexer.crt"

echo "==> Done. Generated:"
echo "    CA:     $OUT_DIR/ca.crt"
echo "    Server: $OUT_DIR/server.crt / $OUT_DIR/server.key"
echo "    Client: $OUT_DIR/indexer.crt / $OUT_DIR/indexer.key"
