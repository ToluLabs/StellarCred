import { IconLock, IconShieldCheck } from "@tabler/icons-react";
import { Badge } from "./Badge";
import { truncateHash } from "@/lib/format";
import { sanitizeCardFields, sanitizeCredentialText } from "@/lib/security/credential-sanitizer";

export interface CardField {
  label: string;
  value: string | null;
}

interface Props {
  issuer: string;
  type: string;
  holder: string;
  network?: string;
  fields: CardField[];
  proofHash?: string;
  validity?: string;
}

export function CredentialCard({
  issuer,
  type,
  holder,
  network = "stellar:testnet",
  fields,
  proofHash,
  validity,
}: Props) {
  const safeIssuer = sanitizeCredentialText(issuer, { maxLength: 128 });
  const safeType = sanitizeCredentialText(type, { maxLength: 128 });
  const safeHolder = sanitizeCredentialText(holder, { maxLength: 128 });
  const safeNetwork = sanitizeCredentialText(network, { maxLength: 64 });
  const safeValidity = validity ? sanitizeCredentialText(validity, { maxLength: 64 }) : undefined;
  const safeFields = sanitizeCardFields(fields);

  return (
    <article
      aria-label={`${safeType} credential issued by ${safeIssuer}`}
      style={{
        position: "relative",
        maxWidth: 400,
        width: "100%",
        /* gradient border via background on wrapper */
        padding: "1px",
        borderRadius: "20px",
        background:
          "linear-gradient(145deg, color-mix(in srgb, var(--accent) 35%, transparent) 0%, var(--border-strong) 40%, color-mix(in srgb, var(--accent) 15%, transparent) 100%)",
        boxShadow:
          "0 0 60px color-mix(in srgb, var(--accent) 8%, transparent), 0 24px 64px rgba(0,0,0,0.15)",
      }}
    >
      {/* glow orb behind card */}
      <div
        aria-hidden="true"
        style={{
          position: "absolute",
          top: "30%",
          left: "50%",
          transform: "translate(-50%, -50%)",
          width: 200,
          height: 200,
          borderRadius: "50%",
          background:
            "radial-gradient(circle, color-mix(in srgb, var(--accent) 15%, transparent) 0%, transparent 70%)",
          pointerEvents: "none",
          filter: "blur(20px)",
          zIndex: 0,
        }}
      />

      <div
        style={{
          position: "relative",
          zIndex: 1,
          borderRadius: "19px",
          background: "var(--bg-raised)",
          overflow: "hidden",
          padding: "1.5rem",
        }}
      >
        {/* top shimmer strip */}
        <div
          aria-hidden="true"
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            height: "1px",
            background:
              "linear-gradient(90deg, transparent, color-mix(in srgb, var(--accent) 40%, transparent) 40%, var(--border-strong) 60%, transparent)",
          }}
        />

        {/* header */}
        <div className="between" style={{ marginBottom: "1.25rem" }}>
          <div className="row" style={{ gap: "0.5rem" }}>
            <IconShieldCheck size={16} color="var(--accent)" stroke={1.8} aria-hidden="true" />
            <span
              style={{
                fontSize: "0.72rem",
                fontWeight: 600,
                letterSpacing: "0.06em",
                textTransform: "uppercase",
                color: "var(--accent)",
              }}
            >
              {safeIssuer}
            </span>
          </div>
          <Badge variant="verified" dot={false}>
            Verified
          </Badge>
        </div>

        <h2 style={{ marginBottom: "0.35rem", fontSize: "1.35rem" }}>{safeType}</h2>
        <div className="mono faint" style={{ marginBottom: "1.4rem", fontSize: "0.75rem" }}>
          {safeHolder} · {safeNetwork}
        </div>

        <dl
          style={{
            margin: 0,
            background: "var(--bg-soft)",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius)",
            overflow: "hidden",
          }}
        >
          {safeFields.map((f, i) => (
            <div
              key={f.label}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "0.65rem 0.9rem",
                borderTop: i === 0 ? "none" : "1px solid var(--border)",
              }}
            >
              <dt style={{ fontSize: "0.8rem", color: "var(--muted)" }}>{f.label}</dt>
              {f.value ? (
                <dd className="mono accent" style={{ margin: 0, fontSize: "0.8rem" }}>
                  {f.value}
                </dd>
              ) : (
                <dd className="row faint" style={{ margin: 0, gap: "0.3rem", fontSize: "0.75rem" }}>
                  <IconLock size={11} aria-hidden="true" />
                  Private
                  <span className="sr-only"> (not disclosed by the proof)</span>
                </dd>
              )}
            </div>
          ))}
        </dl>

        {(proofHash || validity) && (
          <div
            style={{
              marginTop: "1.1rem",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <span className="mono faint" style={{ fontSize: "0.72rem" }}>
              <span aria-hidden="true">π </span>
              <span className="sr-only">Proof hash: </span>
              {proofHash ? truncateHash(proofHash) : "—"}
            </span>
            {safeValidity && (
              <span
                className="mono"
                style={{
                  fontSize: "0.72rem",
                  color: "var(--accent)",
                  background: "rgba(74,234,164,0.1)",
                  border: "1px solid rgba(74,234,164,0.25)",
                  padding: "0.15rem 0.5rem",
                  borderRadius: "999px",
                }}
              >
                {safeValidity}
              </span>
            )}
          </div>
        )}
      </div>
    </article>
  );
}
