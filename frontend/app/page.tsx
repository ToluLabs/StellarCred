import type { Metadata } from "next";
import Link from "next/link";
import {
  IconArrowRight,
  IconShieldLock,
  IconFingerprint,
  IconCloudUpload,
  IconBolt,
  IconCode,
  IconUserCheck,
  IconRouteSquare,
} from "@tabler/icons-react";
import { CredentialCard } from "@/components/CredentialCard";
import { getTranslations } from "next-intl/server";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("meta");
  return {
    title: t("title"),
    description: t("description"),
    openGraph: {
      title: t("title"),
      description: t("description"),
      siteName: "StellarCred",
      type: "website",
    },
    twitter: { card: "summary", title: t("title"), description: t("description") },
  };
}

const ECOSYSTEM = ["LendFi", "StellarSwap", "PayrollX", "RWA Market", "TreasuryHub"];

function CodeBlock({ children }: { children: string }) {
  return (
    <pre
      style={{
        fontFamily: "var(--font-mono), monospace",
        fontSize: "0.8rem",
        background: "var(--bg-raised)",
        border: "1px solid var(--border)",
        borderRadius: "var(--radius)",
        padding: "1rem 1.25rem",
        overflowX: "auto",
        lineHeight: 1.7,
        color: "var(--muted)",
        margin: 0,
        whiteSpace: "pre",
      }}
    >
      <code style={{ color: "var(--text)" }}>{children}</code>
    </pre>
  );
}

const STEPS = [
  {
    n: "01",
    icon: <IconFingerprint size={20} stroke={1.5} color="var(--accent)" />,
    titleKey: "how_it_works.step_01_title",
    bodyKey: "how_it_works.step_01_body",
  },
  {
    n: "02",
    icon: <IconBolt size={20} stroke={1.5} color="var(--accent)" />,
    titleKey: "how_it_works.step_02_title",
    bodyKey: "how_it_works.step_02_body",
  },
  {
    n: "03",
    icon: <IconCloudUpload size={20} stroke={1.5} color="var(--accent)" />,
    titleKey: "how_it_works.step_03_title",
    bodyKey: "how_it_works.step_03_body",
  },
];

const STATS = [
  { value: "4", labelKey: "stats.types" },
  { value: "UltraHonk", labelKey: "stats.system" },
  { value: "~10s", labelKey: "stats.generation" },
  { valueKey: "stats.validityValue", labelKey: "stats.validity" },
] as const;

export default async function Home() {
  const t = await getTranslations("home");
  return (
    <>
      {/* ── Hero ─────────────────────────────────────────────────────── */}
      <section className="reveal" style={{ paddingTop: "3rem" }}>
        {/* eyebrow chip */}
        <div style={{ marginBottom: "2rem" }}>
          <span
            className="eyebrow row"
            style={{
              display: "inline-flex",
              fontSize: "0.6rem",
              gap: "0.45rem",
              padding: "0.35rem 0.75rem",
              background: "rgba(62,207,142,0.07)",
              border: "1px solid rgba(62,207,142,0.2)",
              borderRadius: "999px",
              color: "var(--accent)",
            }}
          >
            <IconShieldLock size={13} stroke={2} />
            {t("hero.badge")}
          </span>
        </div>

        <div className="grid grid-2" style={{ alignItems: "center", gap: "4rem" }}>
          {/* left: copy */}
          <div>
            <h1 style={{ marginBottom: "1.25rem" }}>
              {t("hero.title_part1")} <span className="gradient-text">{t("hero.title_part2")}</span>
            </h1>

            <p className="lead" style={{ maxWidth: 480, marginBottom: "2rem" }}>
              {t("hero.subtitle")}
            </p>

            <div className="row" style={{ gap: "0.65rem", flexWrap: "wrap" }}>
              <Link href="/apps" className="btn btn-primary btn-lg">
                {t("hero.cta_demo")}
                <IconArrowRight size={16} />
              </Link>
              <Link href="/verify" className="btn btn-secondary btn-lg">
                {t("hero.cta_credential")}
              </Link>
            </div>
          </div>

          {/* right: credential card */}
          <div style={{ display: "flex", justifyContent: "right" }}>
            <CredentialCard
              issuer={t("card.issuer")}
              type={t("card.type")}
              holder="GA7X…K3NP"
              fields={[
                { label: t("card.kycStatus"), value: t("card.verified") },
                { label: t("card.age"), value: null },
                { label: t("card.country"), value: null },
                { label: t("card.incomeRange"), value: null },
              ]}
              proofHash="0x4a3f8b2c00d9e1"
              validity={t("card.validity")}
            />
          </div>
        </div>

        {/* stats strip */}
        <div className="stats-strip reveal" style={{ marginTop: "3.5rem" }}>
          {STATS.map((s, i) => (
            <div key={s.labelKey} style={{ display: "contents" }}>
              <div className="stat-item">
                <span className="stat-value gradient-text">
                  {"value" in s ? s.value : t(s.valueKey)}
                </span>
                <span className="stat-label">{t(s.labelKey)}</span>
              </div>
              {i < STATS.length - 1 && <div className="stat-divider" />}
            </div>
          ))}
        </div>
      </section>

      {/* ── How it works ─────────────────────────────────────────────── */}
      <section style={{ marginTop: "8rem" }}>
        <div style={{ marginBottom: "2.5rem" }}>
          <p className="eyebrow" style={{ marginBottom: "0.75rem" }}>
            {t("how_it_works.eyebrow")}
          </p>
          <h2>{t("how_it_works.title")}</h2>
        </div>

        <div className="grid grid-3" style={{ gap: "1.25rem" }}>
          {STEPS.map((s) => (
            <div
              key={s.n}
              className="card card-link"
              style={{ display: "flex", flexDirection: "column", gap: "1rem" }}
            >
              <div
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: "var(--radius-sm)",
                  background: "rgba(62,207,142,0.08)",
                  border: "1px solid rgba(62,207,142,0.18)",
                  display: "grid",
                  placeItems: "center",
                  flexShrink: 0,
                }}
              >
                {s.icon}
              </div>
              <div>
                <p className="feature-num">{s.n}</p>
                <h3 style={{ marginBottom: "0.5rem" }}>{t(s.titleKey)}</h3>
                <p className="muted" style={{ fontSize: "0.9rem", lineHeight: 1.65 }}>
                  {t(s.bodyKey)}
                </p>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* ── Verified once. Trusted everywhere. ───────────────────────── */}
      <section style={{ marginTop: "8rem" }}>
        <div style={{ marginBottom: "2rem" }}>
          <p className="eyebrow" style={{ marginBottom: "0.75rem" }}>
            {t("trusted_everywhere.eyebrow")}
          </p>
          <h2>{t("trusted_everywhere.title")}</h2>
          <p className="lead" style={{ fontSize: "1rem", marginTop: "0.5rem" }}>
            {t("trusted_everywhere.subtitle_full")}
          </p>
        </div>

        <CodeBlock>{`// Any Stellar protocol
import { StellarCred } from "@stellarcred/sdk";

const canDeposit = await StellarCred.hasClaim(wallet, "kyc");`}</CodeBlock>

        <div className="row" style={{ gap: "0.6rem", flexWrap: "wrap", marginTop: "1.75rem" }}>
          {ECOSYSTEM.map((name) => (
            <span
              key={name}
              style={{
                padding: "0.45rem 0.9rem",
                borderRadius: "999px",
                border: "1px solid var(--border)",
                background: "rgba(255,255,255,0.02)",
                fontSize: "0.8125rem",
                color: "var(--muted)",
              }}
            >
              {name}
            </span>
          ))}
        </div>
      </section>

      {/* ── Two ways to get verified ─────────────────────────────────── */}
      <section style={{ marginTop: "8rem" }}>
        <div style={{ marginBottom: "2.5rem" }}>
          <p className="eyebrow" style={{ marginBottom: "0.75rem" }}>
            {t("trusted_everywhere.flowsEyebrow")}
          </p>
          <h2>{t("trusted_everywhere.flowsTitle")}</h2>
        </div>

        <div className="grid grid-2" style={{ gap: "1.25rem" }}>
          {/* Verify directly */}
          <div className="card" style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
            <div
              style={{
                width: 38,
                height: 38,
                borderRadius: "var(--radius-sm)",
                background: "rgba(62,207,142,0.08)",
                border: "1px solid rgba(62,207,142,0.18)",
                display: "grid",
                placeItems: "center",
              }}
            >
              <IconUserCheck size={20} stroke={1.5} color="var(--accent)" />
            </div>
            <div>
              <h3 style={{ marginBottom: "0.5rem" }}>{t("trusted_everywhere.direct_verify")}</h3>
              <p className="muted" style={{ fontSize: "0.9rem", lineHeight: 1.65 }}>
                {t("trusted_everywhere.direct_verify_body")}
              </p>
            </div>
            <Link
              href="/verify"
              className="btn btn-primary btn-sm"
              style={{ alignSelf: "flex-start" }}
            >
              {t("trusted_everywhere.get_verified")}
              <IconArrowRight size={14} />
            </Link>
          </div>

          {/* Verify through an app */}
          <div className="card" style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
            <div
              style={{
                width: 38,
                height: 38,
                borderRadius: "var(--radius-sm)",
                background: "rgba(62,207,142,0.08)",
                border: "1px solid rgba(62,207,142,0.18)",
                display: "grid",
                placeItems: "center",
              }}
            >
              <IconRouteSquare size={20} stroke={1.5} color="var(--accent)" />
            </div>
            <div>
              <h3 style={{ marginBottom: "0.5rem" }}>
                {t("trusted_everywhere.verify_through_app")}
              </h3>
              <p className="muted" style={{ fontSize: "0.9rem", lineHeight: 1.65 }}>
                {t("trusted_everywhere.verify_through_app_body")}
              </p>
            </div>
            <div
              className="row mono"
              style={{
                gap: "0.5rem",
                fontSize: "0.8rem",
                color: "var(--muted)",
                flexWrap: "wrap",
              }}
            >
              <span>LendFi</span>
              <IconArrowRight size={13} color="var(--faint)" />
              <span style={{ color: "var(--accent)" }}>StellarCred</span>
              <IconArrowRight size={13} color="var(--faint)" />
              <span>LendFi</span>
            </div>
          </div>
        </div>
      </section>

      {/* ── Built for developers ─────────────────────────────────────── */}
      <section style={{ marginTop: "8rem" }}>
        <div style={{ marginBottom: "2.5rem" }}>
          <p className="eyebrow row" style={{ marginBottom: "0.75rem", gap: "0.4rem" }}>
            <IconCode size={13} stroke={2} /> {t("developers.eyebrow")}
          </p>
          <h2>{t("developers.title")}</h2>
        </div>

        <div className="grid grid-3" style={{ gap: "1.25rem" }}>
          <div
            className="card"
            style={{ display: "flex", flexDirection: "column", gap: "0.85rem" }}
          >
            <p className="feature-num">01</p>
            <h3 style={{ fontSize: "1rem" }}>{t("developers.claim")}</h3>
            <CodeBlock>{`stellarcred.hasClaim(
  wallet, 'kyc'
)`}</CodeBlock>
          </div>
          <div
            className="card"
            style={{ display: "flex", flexDirection: "column", gap: "0.85rem" }}
          >
            <p className="feature-num">02</p>
            <h3 style={{ fontSize: "1rem" }}>{t("developers.redirect")}</h3>
            <CodeBlock>{`StellarCred.buildVerifyUrl({
  returnUrl,
  claim: 'kyc'
})`}</CodeBlock>
          </div>
          <div
            className="card"
            style={{ display: "flex", flexDirection: "column", gap: "0.85rem" }}
          >
            <p className="feature-num">03</p>
            <h3 style={{ fontSize: "1rem" }}>{t("developers.verified")}</h3>
            <p className="muted" style={{ fontSize: "0.875rem", lineHeight: 1.65 }}>
              {t("developers.verified_body")}
            </p>
          </div>
        </div>

        <div style={{ marginTop: "1.75rem" }}>
          <Link href="/developers" className="btn btn-secondary btn-sm">
            {t("developers.learn_more")}
            <IconArrowRight size={14} />
          </Link>
        </div>
      </section>

      {/* ── CTA strip ────────────────────────────────────────────────── */}
      <section style={{ marginTop: "8rem" }}>
        <div
          style={{
            padding: "3rem",
            borderRadius: "var(--radius-xl)",
            background:
              "linear-gradient(135deg, rgba(62,207,142,0.06) 0%, rgba(62,207,142,0.02) 100%)",
            border: "1px solid rgba(62,207,142,0.15)",
            textAlign: "center",
          }}
        >
          <h2 style={{ marginBottom: "0.75rem" }}>{t("cta.title")}</h2>
          <p
            className="muted"
            style={{ marginBottom: "2rem", maxWidth: 440, margin: "0 auto 2rem" }}
          >
            {t("cta.subtitle")}
          </p>
          <div
            className="row"
            style={{ justifyContent: "center", gap: "0.65rem", flexWrap: "wrap" }}
          >
            <Link href="/verify" className="btn btn-primary btn-lg">
              {t("cta.get_started")}
              <IconArrowRight size={16} />
            </Link>
            <Link href="/holder" className="btn btn-secondary btn-lg">
              {t("cta.dashboard")}
            </Link>
          </div>
        </div>
      </section>
    </>
  );
}
