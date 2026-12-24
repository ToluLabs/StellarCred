// Standards-compliant PDF 1.4 generator for printable cryptographic
// verification receipts (Issue #1050).
//
// Produces a valid binary PDF document (%PDF-1.4) with exact byte-offset xref
// tables, Type1 Helvetica/Helvetica-Bold/Courier fonts, automatic pagination
// for large public-input arrays, and full cryptographic proof metadata so
// enterprise compliance teams can archive and print offline records directly.

import {
  canonicalizeJson,
  type VerificationReceiptJsonLd,
} from "./verification-receipt";

const pdfEncoder = new TextEncoder();

/** Normalize Unicode punctuation/operators into printable WinAnsi/ASCII for Type1 PDF fonts. */
export function sanitizePdfText(raw: string): string {
  return raw
    .replace(/≥/g, ">=")
    .replace(/≤/g, "<=")
    .replace(/[·•]/g, "-")
    .replace(/[—–]/g, "-")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[^\x20-\x7E]/g, "?");
}

export function escapePdfLiteral(raw: string): string {
  return sanitizePdfText(raw)
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

export function wrapFixedWidth(text: string, maxCols: number): string[] {
  const clean = sanitizePdfText(text);
  if (clean.length <= maxCols) return [clean];
  const chunks: string[] = [];
  for (let i = 0; i < clean.length; i += maxCols) {
    chunks.push(clean.slice(i, i + maxCols));
  }
  return chunks;
}

type PdfFontRef = "F1" | "F2" | "F3";

interface PdfLineSpec {
  font: PdfFontRef;
  size: number;
  text: string;
  gapBefore?: number;
  indent?: number;
}

function buildReceiptPdfLines(receipt: VerificationReceiptJsonLd): PdfLineSpec[] {
  const lines: PdfLineSpec[] = [];
  const addSection = (heading: string) => {
    lines.push({ font: "F2", size: 10.5, text: heading.toUpperCase(), gapBefore: 10 });
  };
  const addField = (label: string, value: string, mono = false) => {
    lines.push({ font: "F2", size: 8.5, text: `${label}:`, gapBefore: 4 });
    const cols = mono ? 76 : 86;
    for (const chunk of wrapFixedWidth(value, cols)) {
      lines.push({ font: mono ? "F3" : "F1", size: mono ? 8 : 9, text: chunk, indent: 10 });
    }
  };

  lines.push({ font: "F2", size: 15, text: "STELLARCRED VERIFICATION RECEIPT" });
  lines.push({
    font: "F1",
    size: 9,
    text: "Cryptographically Verifiable Zero-Knowledge Compliance Record (JSON-LD / JWS)",
    gapBefore: 2,
  });

  addSection("1. Verification Summary");
  addField("Status", "VERIFIED ON-CHAIN");
  addField("Receipt ID", receipt.id, true);
  addField("Timestamp (UTC)", receipt.timestamp, true);
  addField("Transaction Hash", receipt.transactionHash, true);
  if (receipt.verificationEvidence.explorerUrl) {
    addField("Stellar Explorer URL", receipt.verificationEvidence.explorerUrl, true);
  }
  addField(
    "Verifier & Network",
    `${receipt.verifier.name} (${receipt.verifier.network})`,
  );
  if (receipt.verifier.proofRegistryContract) {
    addField("ProofRegistry Contract", receipt.verifier.proofRegistryContract, true);
  }
  addField("Holder Address", receipt.verificationEvidence.holder, true);
  if (receipt.verificationEvidence.issuerId) {
    addField("Issuer ID", receipt.verificationEvidence.issuerId, true);
  }
  if (receipt.verificationEvidence.claim) {
    addField("Verified Statement", receipt.verificationEvidence.claim);
  }

  addSection("2. Schema & Circuit Reference");
  addField("Schema Reference", receipt.schemaReference, true);
  addField(
    "Circuit Identity",
    `${receipt.credentialSchema.credentialType} v${receipt.credentialSchema.circuitVersion} (VK v${receipt.credentialSchema.vkVersion})`,
    true,
  );

  addSection(`3. Public Inputs (${receipt.publicInputs.length})`);
  addField("Public Inputs SHA-256", receipt.verificationEvidence.publicInputsSha256, true);
  if (receipt.publicInputs.length === 0) {
    lines.push({ font: "F3", size: 8, text: "(no public field elements)", indent: 10 });
  } else {
    receipt.publicInputs.forEach((pi, idx) => {
      for (const chunk of wrapFixedWidth(`[${idx}] ${pi}`, 76)) {
        lines.push({ font: "F3", size: 8, text: chunk, indent: 10 });
      }
    });
  }
  return lines;
}

function appendSignatureLines(
  lines: PdfLineSpec[],
  receipt: VerificationReceiptJsonLd,
): PdfLineSpec[] {
  const addField = (label: string, value: string) => {
    lines.push({ font: "F2", size: 8.5, text: `${label}:`, gapBefore: 4 });
    for (const chunk of wrapFixedWidth(value, 76)) {
      lines.push({ font: "F3", size: 8, text: chunk, indent: 10 });
    }
  };
  lines.push({
    font: "F2",
    size: 10.5,
    text: "4. CRYPTOGRAPHIC DIGITAL SIGNATURE",
    gapBefore: 10,
  });
  addField("Proof Suite", `${receipt.proof.type} (${receipt.proof.algorithm})`);
  addField("Verification Method", receipt.proof.verificationMethod);
  addField("Public Key (JWK)", canonicalizeJson(receipt.proof.publicKeyJwk));
  addField("Canonical Payload SHA-256", receipt.proof.payloadSha256);
  addField("Signature Hex", receipt.proof.signatureValue);
  addField("Detached JWS", receipt.proof.jws);
  lines.push({
    font: "F1",
    size: 7.5,
    text: "Offline verification: canonicalize unsigned JSON-LD fields, verify SHA-256 digest and detached JWS against Public Key JWK.",
    gapBefore: 10,
  });
  return lines;
}

function paginateReceiptStreams(lines: PdfLineSpec[]): string[] {
  const TOP_Y = 744;
  const BOTTOM_Y = 58;
  const LEFT_X = 48;
  const pages: string[][] = [[]];
  let y = TOP_Y;

  for (const spec of lines) {
    const lineHeight = Math.ceil(spec.size * 1.32);
    const needed = (spec.gapBefore ?? 0) + lineHeight;
    if (y - needed < BOTTOM_Y) {
      pages.push([]);
      y = TOP_Y;
    } else if (spec.gapBefore) {
      y -= spec.gapBefore;
    }
    const x = LEFT_X + (spec.indent ?? 0);
    const currentStream = pages[pages.length - 1];
    currentStream.push(
      `BT /${spec.font} ${spec.size} Tf 1 0 0 1 ${x} ${y} Tm (${escapePdfLiteral(spec.text)}) Tj ET`,
    );
    y -= lineHeight;
  }

  return pages.map((cmds, idx) => {
    const footer = `BT /F1 7.5 Tf 1 0 0 1 ${LEFT_X} 34 Tm (StellarCred Verification Receipt - Page ${idx + 1} of ${pages.length}) Tj ET`;
    const divider = `0.82 0.84 0.87 RG 0.6 w ${LEFT_X} 724 m 564 724 l S`;
    return [divider, ...cmds, footer].join("\n");
  });
}

export function renderVerificationReceiptPdf(receipt: VerificationReceiptJsonLd): Uint8Array {
  const allLines = appendSignatureLines(buildReceiptPdfLines(receipt), receipt);
  const pageStreams = paginateReceiptStreams(allLines);

  // Object layout:
  // 1: Catalog, 2: Pages, 3: Helvetica, 4: Helvetica-Bold, 5: Courier, 6: Info
  // 7..(6 + 2*N): Pairs of (Page object, Content stream object)
  const objects: string[] = [];
  const pageObjNums: number[] = [];

  for (let i = 0; i < pageStreams.length; i++) {
    pageObjNums.push(7 + i * 2);
  }

  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(
    `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageObjNums.length} >>`,
  );
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  objects.push(
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
  );
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>");
  objects.push(
    `<< /Title (${escapePdfLiteral(`StellarCred Verification Receipt ${receipt.transactionHash.slice(0, 12)}`)}) /Subject (${escapePdfLiteral(receipt.schemaReference)}) /Creator (StellarCred Verifiable Receipt Exporter) >>`,
  );

  for (let i = 0; i < pageStreams.length; i++) {
    const contentObjNum = 8 + i * 2;
    const streamBody = pageStreams[i];
    const streamByteLen = pdfEncoder.encode(streamBody).byteLength;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${contentObjNum} 0 R >>`,
    );
    objects.push(`<< /Length ${streamByteLen} >>\nstream\n${streamBody}\nendstream`);
  }

  const chunks: string[] = ["%PDF-1.4\n"];
  let byteCursor = pdfEncoder.encode(chunks[0]).byteLength;
  const offsets: number[] = [0];

  for (let idx = 0; idx < objects.length; idx++) {
    offsets.push(byteCursor);
    const serialized = `${idx + 1} 0 obj\n${objects[idx]}\nendobj\n`;
    chunks.push(serialized);
    byteCursor += pdfEncoder.encode(serialized).byteLength;
  }

  const xrefOffset = byteCursor;
  const totalEntries = objects.length + 1;
  const xrefLines = [`xref\n0 ${totalEntries}\n0000000000 65535 f \n`];
  for (let idx = 1; idx < offsets.length; idx++) {
    xrefLines.push(`${String(offsets[idx]).padStart(10, "0")} 00000 n \n`);
  }
  const footer =
    xrefLines.join("") +
    `trailer\n<< /Size ${totalEntries} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(footer);

  return pdfEncoder.encode(chunks.join(""));
}

export function buildReceiptFilename(
  receipt: VerificationReceiptJsonLd,
  format: "jsonld" | "pdf",
): string {
  const shortTx = receipt.transactionHash.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12) || "receipt";
  const datePart = receipt.timestamp.slice(0, 10);
  const ext = format === "jsonld" ? "jsonld" : "pdf";
  return `stellarcred-receipt-${receipt.credentialSchema.credentialType}-${datePart}-${shortTx}.${ext}`;
}

export function triggerReceiptDownload(
  content: Uint8Array | string,
  filename: string,
  mimeType: string,
): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const blobPart: BlobPart =
    typeof content === "string" ? content : (content.slice().buffer as ArrayBuffer);
  const blob = new Blob([blobPart], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
