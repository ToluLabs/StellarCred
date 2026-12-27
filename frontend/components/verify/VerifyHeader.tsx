"use client";

import { CredentialBrand } from "@/components/CredentialBrand";
import { WalletButton } from "@/components/WalletButton";

export function VerifyHeader() {
  return (
    <div className="between credential-page-header">
      <div className="credential-page-heading">
        <CredentialBrand />
        <span className="eyebrow">Verify</span>
        <h1>Get verified</h1>
      </div>
      <WalletButton />
    </div>
  );
}
