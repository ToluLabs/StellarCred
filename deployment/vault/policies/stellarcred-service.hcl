# StellarCred app-server policy (least privilege).
#
# Applied to the token the Next.js server authenticates with (AppRole role
# "stellarcred"; see deployment/vault/README.md section 4). The server only
# ever reads: it never writes, lists, or deletes issuer signing keys.
#
# Install with:
#   vault policy write stellarcred-service deployment/vault/policies/stellarcred-service.hcl

# Default deployment-wide issuer signing key.
path "secret/data/stellarcred/issuer/*" {
  capabilities = ["read"]
}

# Per-tenant issuer signing keys.
path "secret/data/stellarcred/tenants/*" {
  capabilities = ["read"]
}

# Metadata reads let the service distinguish "no secret configured" from
# "secret exists but read was denied" without exposing secret material.
path "secret/metadata/stellarcred/issuer/*" {
  capabilities = ["read"]
}

path "secret/metadata/stellarcred/tenants/*" {
  capabilities = ["read"]
}

# Health endpoint used by the provider's healthCheck().
path "sys/health" {
  capabilities = ["read"]
}
