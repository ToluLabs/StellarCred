# Tenant administrator policy template (multi-tenant deployments).
#
# Tenants administer their own signing keys through Vault-issued credentials
# (AppRole or OIDC) whose entity metadata carries tenant_id. Templating binds
# every path to that tenant's own prefix, so one tenant can never read, write,
# or even enumerate another tenant's secrets.
#
# Install with:
#   vault policy write tenant-admin deployment/vault/policies/tenant-admin-template.hcl

path "secret/data/stellarcred/tenants/{{identity.entity.metadata.tenant_id}}/*" {
  capabilities = ["create", "read", "update", "delete"]
}

path "secret/metadata/stellarcred/tenants/{{identity.entity.metadata.tenant_id}}/*" {
  capabilities = ["list", "read", "delete"]
}
