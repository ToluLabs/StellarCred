// LanguageSwitcher persistence (#131): the choice is saved to
// localStorage and read back on a later visit to an unprefixed URL.
import { render, screen, fireEvent } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { LanguageSwitcher } from "./LanguageSwitcher";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  pathname: "/",
  locale: "en",
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
  usePathname: () => mocks.pathname,
}));

vi.mock("next-intl", () => ({
  useLocale: () => mocks.locale,
  useTranslations: () => (key: string, values?: Record<string, string>) =>
    key === "currentLanguage" ? `Current language: ${values?.language}` : "Select language",
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pathname = "/";
  mocks.locale = "en";
  localStorage.clear();
});

describe("LanguageSwitcher", () => {
  it("restores a stored Spanish preference on an unprefixed URL", () => {
    localStorage.setItem("preferred-locale", "es");
    render(<LanguageSwitcher />);
    expect(mocks.replace).toHaveBeenCalledWith("/es");
  });

  it("does not fight an explicit locale prefix in the URL", () => {
    localStorage.setItem("preferred-locale", "es");
    mocks.pathname = "/es/verify";
    mocks.locale = "es";
    render(<LanguageSwitcher />);
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("ignores a stored value that is not a supported locale", () => {
    localStorage.setItem("preferred-locale", "fr");
    render(<LanguageSwitcher />);
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("saves the choice to localStorage when switching", () => {
    render(<LanguageSwitcher />);
    fireEvent.click(screen.getByLabelText("Select language"));
    fireEvent.click(screen.getByRole("option", { name: /Español/ }));
    expect(localStorage.getItem("preferred-locale")).toBe("es");
    expect(mocks.push).toHaveBeenCalledWith("/es");
  });
});
