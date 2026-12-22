import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import {
  PrototypePollutionError,
  CredentialClaimParamsSchema,
  findDangerousKey,
  isDangerousObjectKey,
  safeJsonParse,
  sanitizeCardFields,
  sanitizeClaimParams,
  sanitizeCredentialHtml,
  sanitizeCredentialText,
  sanitizePlainObject,
} from "./credential-sanitizer";
import { parseCredential } from "@/lib/credential";
import { CredentialCard } from "@/components/CredentialCard";
import { CredentialPreview } from "@/components/CredentialPreview";

function makeValidCredentialJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "age",
    title: "Age Verified",
    claim: "age >= 18",
    issuer: "Trusted KYC",
    issuerId: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    holder: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    value: "19950615",
    salt: "0x1234abcd",
    commitment: "0xdeadbeef",
    sig: Array(64).fill(1),
    issuerPubX: Array(32).fill(2),
    issuerPubY: Array(32).fill(3),
    issuedAt: 1700000000,
    expiry: "90 days",
    ...overrides,
  });
}

describe("credential-sanitizer (#1093)", () => {
  describe("XSS sanitization (sanitizeCredentialText & sanitizeCredentialHtml)", () => {
    it("strips <script> tags and their executable bodies", () => {
      const payload = 'Verified <script>alert("xss")</script> User';
      const cleaned = sanitizeCredentialText(payload);
      expect(cleaned).not.toContain("<script");
      expect(cleaned).not.toContain("alert(");
      expect(cleaned).toContain("Verified");
      expect(cleaned).toContain("User");
    });

    it("strips <img> and <svg> event handler payloads", () => {
      expect(sanitizeCredentialText("<img src=x onerror=alert(1)>")).toBe("");
      expect(sanitizeCredentialText("<svg onload=\"fetch('https://evil.test')\"></svg>")).toBe("");
      expect(sanitizeCredentialText("KYC <svg/onload=alert(1)><b>Complete</b>")).toBe(
        "KYC Complete",
      );
    });

    it("strips nested/obfuscated tags and <iframe> elements", () => {
      const cleaned = sanitizeCredentialText(
        '<iframe src="javascript:alert(1)"></iframe><scr<script>ipt>alert(1)</script>',
      );
      expect(cleaned).not.toContain("<iframe");
      expect(cleaned).not.toContain("<script");
      expect(cleaned).not.toContain("javascript:");
    });

    it("neutralizes javascript:, vbscript:, and data:text/html URI schemes", () => {
      expect(sanitizeCredentialText("javascript:alert(1)")).not.toMatch(/javascript:/i);
      expect(sanitizeCredentialText("JaVaScRiPt:alert(document.cookie)")).not.toMatch(
        /javascript:/i,
      );
      expect(sanitizeCredentialText("vbscript:msgbox(1)")).not.toMatch(/vbscript:/i);
      expect(sanitizeCredentialText("data:text/html,<script>alert(1)</script>")).not.toMatch(
        /data:text\/html/i,
      );
    });

    it("strips NUL bytes, control chars, and Unicode bidi override characters", () => {
      const payload = "Admin\u0000\u202Etxt.exe\u2066";
      const cleaned = sanitizeCredentialText(payload);
      expect(cleaned).toBe("Admintxt.exe");
    });

    it("enforces maxLength and handles non-primitive inputs safely", () => {
      expect(sanitizeCredentialText("a".repeat(1000), { maxLength: 32 })).toHaveLength(32);
      expect(sanitizeCredentialText(null)).toBe("");
      expect(sanitizeCredentialText(undefined)).toBe("");
      expect(sanitizeCredentialText({ nested: true })).toBe("");
      expect(sanitizeCredentialText(() => "evil")).toBe("");
      expect(sanitizeCredentialText(42)).toBe("42");
      expect(sanitizeCredentialText(true)).toBe("true");
    });

    it("sanitizes inline HTML while forbidding active elements and event attributes", () => {
      const cleaned = sanitizeCredentialHtml(
        '<strong>Verified</strong> <img src=x onerror=alert(1)> <a href="javascript:alert(1)">click</a>',
      );
      expect(cleaned).toContain("<strong>Verified</strong>");
      expect(cleaned).not.toContain("<img");
      expect(cleaned).not.toContain("onerror");
      expect(cleaned).not.toContain("javascript:");
    });
  });

  describe("Prototype pollution protection", () => {
    it("identifies dangerous prototype keys", () => {
      expect(isDangerousObjectKey("__proto__")).toBe(true);
      expect(isDangerousObjectKey("constructor")).toBe(true);
      expect(isDangerousObjectKey("prototype")).toBe(true);
      expect(isDangerousObjectKey("threshold_years")).toBe(false);
    });

    it("rejects __proto__ and constructor.prototype in safeJsonParse", () => {
      const protoPayload = '{"__proto__": {"polluted": true}, "safe": "ok"}';
      expect(() => safeJsonParse(protoPayload)).toThrow(PrototypePollutionError);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();

      const ctorPayload = '{"constructor": {"prototype": {"isAdmin": true}}}';
      expect(() => safeJsonParse(ctorPayload)).toThrow(PrototypePollutionError);
      expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();

      const nestedPayload = '{"claimParams": {"__proto__": {"bypass": true}}}';
      expect(() => safeJsonParse(nestedPayload)).toThrow(PrototypePollutionError);
      expect(({} as Record<string, unknown>).bypass).toBeUndefined();
    });

    it("detects dangerous keys recursively via findDangerousKey", () => {
      const obj = Object.create(null) as Record<string, unknown>;
      obj["__proto__"] = { polluted: true };
      expect(findDangerousKey({ nested: [obj] })).toBe("__proto__");
      expect(findDangerousKey({ threshold: "18", restricted: ["US"] })).toBeNull();
    });

    it("strips dangerous keys in sanitizePlainObject when rejectDangerousKeys is false", () => {
      const malicious = JSON.parse('{"__proto__":{"polluted":true},"threshold":"21"}');
      const clean = sanitizePlainObject(malicious, { rejectDangerousKeys: false });
      expect(clean).toEqual({ threshold: "21" });
      expect(Object.prototype.hasOwnProperty.call(clean, "__proto__")).toBe(false);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it("enforces nesting depth limits in sanitizePlainObject", () => {
      const deep = { a: { b: { c: { d: "too deep" } } } };
      expect(() => sanitizePlainObject(deep, { maxDepth: 2 })).toThrow(/maximum allowed nesting/);
    });
  });

  describe("Strict schema validation & claimParams sanitization", () => {
    it("accepts valid claimParams and rejects dangerous keys", () => {
      expect(
        CredentialClaimParamsSchema.safeParse({
          threshold_years: "21",
          restricted: ["KP", "IR"],
          mode: "0",
        }).success,
      ).toBe(true);

      const bad = JSON.parse('{"__proto__":{"pwned":true},"mode":"0"}');
      expect(CredentialClaimParamsSchema.safeParse(bad).success).toBe(false);
    });

    it("sanitizes untrusted claimParams keys, strings, and arrays", () => {
      const malicious = JSON.parse(
        '{"__proto__":{"polluted":true},"<script>x</script>country":["US","<img src=x onerror=alert(1)>CA"],"threshold":"<b>18</b>"}',
      );
      const sanitized = sanitizeClaimParams(malicious);
      expect(sanitized).toEqual({
        country: "US, CA",
        threshold: "18",
      });
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it("sanitizes card fields preserving null private values", () => {
      const fields = sanitizeCardFields([
        { label: "Age <script>alert(1)</script>", value: "<img src=x onerror=alert(1)>21+" },
        { label: "Income", value: null },
      ]);
      expect(fields).toEqual([
        { label: "Age ", value: "21+" },
        { label: "Income", value: null },
      ]);
    });
  });

  describe("parseCredential trust-boundary integration", () => {
    it("rejects credential JSON containing prototype pollution payloads", () => {
      const raw = makeValidCredentialJson();
      const injected = raw.replace("{", '{"__proto__":{"isAdmin":true},');
      expect(() => parseCredential(injected)).toThrow(PrototypePollutionError);
      expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();
    });

    it("sanitizes XSS payloads in credential display fields on import", () => {
      const raw = makeValidCredentialJson({
        title: "Age <script>alert(1)</script>Verified",
        claim: "<img src=x onerror=alert(1)>age >= 18",
        issuer: "<svg onload=alert(1)>Trusted KYC</svg>",
      });
      const parsed = parseCredential(raw);
      expect(parsed.title).toBe("Age Verified");
      expect(parsed.claim).toBe("age >= 18");
      expect(parsed.issuer).toBe("Trusted KYC");
    });
  });

  describe("Component rendering integration", () => {
    it("renders CredentialCard safely when given malicious XSS attributes", () => {
      const { container } = render(
        <CredentialCard
          issuer='<script>alert("issuer")</script>Acme KYC'
          type="<img src=x onerror=alert(1)>Age Verified"
          holder="<svg onload=alert(1)>GABC...123</svg>"
          fields={[
            { label: "<b>Claim</b>", value: "<script>steal()</script>age >= 21" },
            { label: "Secret", value: null },
          ]}
          validity='<iframe src="javascript:alert(1)"></iframe>Valid 90d'
        />,
      );

      expect(container.querySelector("script")).toBeNull();
      expect(container.querySelector("iframe")).toBeNull();
      expect(container.querySelector("img")).toBeNull();
      expect(container.textContent).toContain("Acme KYC");
      expect(container.textContent).toContain("Age Verified");
      expect(container.textContent).toContain("age >= 21");
      expect(container.textContent).toContain("Valid 90d");
      expect(container.textContent).not.toContain("steal()");
    });

    it("renders CredentialPreview safely when given malicious attribute values", () => {
      const { container } = render(
        <CredentialPreview
          data={{
            issuerName: "<script>alert(1)</script>Stellar Issuer",
            issuerId: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
            type: "age",
            title: "<img src=x onerror=alert(1)>Age Verified",
            claimLabel: "age >= 18<script>pwn()</script>",
            attributeLabel: "Date of birth",
            attributeValue: "<svg onload=alert(1)>1995-06-15</svg>",
            holder: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
            expiry: "90 days",
          }}
          onConfirm={() => {}}
          onBack={() => {}}
          busy={false}
        />,
      );

      expect(container.querySelector("script")).toBeNull();
      expect(container.querySelector("img")).toBeNull();
      expect(container.textContent).toContain("Stellar Issuer");
      expect(container.textContent).toContain("1995-06-15");
      expect(container.textContent).not.toContain("pwn()");
    });
  });
});
