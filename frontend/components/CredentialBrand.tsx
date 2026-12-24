/** A shared mark for the public credential surfaces; CSS selects the matching asset. */
export function CredentialBrand() {
  return (
    <span className="credential-brand">
      <span className="credential-brand-mark" aria-hidden="true" />
      <span>StellarCred</span>
    </span>
  );
}
