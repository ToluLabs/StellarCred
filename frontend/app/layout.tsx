import "./globals.css";
import "./credential-surfaces.css";
import type { Metadata } from "next";
import { headers } from "next/headers";
import localFont from "next/font/local";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages, getTranslations } from "next-intl/server";
import { SiteNav } from "@/components/SiteNav";
import { BrowserFallbackBanner } from "@/components/BrowserFallbackBanner";
import { NetworkBanner } from "@/components/NetworkBanner";
import { WalletReconnectBanner } from "@/components/WalletReconnectBanner";
import { RpcStatusBanner } from "@/components/RpcStatusBanner";
import { Footer } from "@/components/Footer";
import { LocaleMetaTags } from "@/components/LocaleMetaTags";
import { WalletProvider } from "@/lib/wallet-context";
import { ToastProvider } from "@/components/Toast";
import { BrowserCapabilityBanner } from "@/components/BrowserCapabilityBanner";
import { THEME_BOOT_SCRIPT } from "@/lib/theme";
import type { Locale } from "@/i18n.config";
// OnboardingWizard is deferred via next/dynamic(ssr:false) inside this client
// wrapper. next/dynamic with ssr:false cannot be used directly in a Server
// Component, so the call lives in a "use client" boundary.
import { OnboardingOverlays } from "@/components/OnboardingOverlays";

// Fonts are vendored as latin-subset variable woff2 files (from Google Fonts)
// instead of next/font/google: the google loader downloads at build time,
// which fails in CI when the runner cannot reach fonts.googleapis.com.
const body = localFont({
  variable: "--font-body",
  preload: false,
  src: [{ path: "./fonts/inter-latin.woff2", weight: "400 500", style: "normal" }],
});

const display = localFont({
  variable: "--font-display",
  preload: false,
  src: [
    {
      path: "./fonts/space-grotesk-latin.woff2",
      weight: "500 700",
      style: "normal",
    },
  ],
});

const mono = localFont({
  variable: "--font-mono",
  preload: false,
  src: [
    {
      path: "./fonts/jetbrains-mono-latin.woff2",
      weight: "400 500",
      style: "normal",
    },
  ],
});

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  try {
    const t = await getTranslations("meta");
    return { title: t("title"), description: t("description") };
  } catch {
    return { title: "StellarCred" };
  }
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  let locale = "en";
  try {
    locale = await getLocale();
  } catch {
    locale = "en";
  }

  let messages = {};
  try {
    messages = await getMessages();
  } catch {
    messages = {};
  }

  const nonce = (await headers()).get("x-nonce") ?? undefined;
  let skipLabel = "Skip to main content";
  try {
    skipLabel = (await getTranslations("common"))("skipToContent");
  } catch {
    // keep English fallback
  }

  return (
    <html
      lang={locale}
      className={`${body.variable} ${display.variable} ${mono.variable}`}
      suppressHydrationWarning
    >
      <head>
        <script
          id="theme-detection"
          nonce={nonce}
          dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }}
        />
        <LocaleMetaTags locale={locale as Locale} />
      </head>
      <body>
        <a href="#main-content" className="skip-link">
          {skipLabel}
        </a>
        <BrowserCapabilityBanner />
        <NextIntlClientProvider messages={messages} locale={locale}>
          <ToastProvider>
            <WalletProvider>
              <OnboardingOverlays />
              <SiteNav />
              <BrowserFallbackBanner />
              <WalletReconnectBanner />
              <NetworkBanner />
              <RpcStatusBanner />
              <main id="main-content" tabIndex={-1} className="container">
                {children}
              </main>
              <Footer />
            </WalletProvider>
          </ToastProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
