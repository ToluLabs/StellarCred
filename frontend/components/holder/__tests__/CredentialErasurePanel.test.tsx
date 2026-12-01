import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CredentialErasurePanel } from "../CredentialErasurePanel";
import * as erasureModule from "@/lib/credential-erasure";
import { STORAGE_KEYS } from "@/lib/storage-keys";

const toastMock = {
  info: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  dismiss: vi.fn(),
};

vi.mock("@/components/Toast", () => ({
  useToast: () => toastMock,
}));

describe("CredentialErasurePanel", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
    toastMock.success.mockClear();
    toastMock.error.mockClear();
  });

  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("requires explicit confirmation before removing credentials and preserves unrelated storage", async () => {
    localStorage.setItem(STORAGE_KEYS.CREDENTIALS, JSON.stringify([{ value: "v", salt: "s" }]));
    localStorage.setItem(STORAGE_KEYS.WALLET_ID, "freighter");
    localStorage.setItem(STORAGE_KEYS.THEME, "dark");

    const onErased = vi.fn();
    render(<CredentialErasurePanel onErased={onErased} />);

    const trigger = screen.getByRole("button", { name: /erase locally stored credentials/i });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = screen.getByRole("alertdialog", {
      name: /erase locally stored credentials\?/i,
    });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(
      screen.getByText(/disconnecting your wallet does not erase credentials/i),
    ).toBeInTheDocument();

    // Nothing removed before confirmation
    expect(localStorage.getItem(STORAGE_KEYS.CREDENTIALS)).not.toBeNull();

    // Initial focus goes to Cancel for destructive action safety
    const cancelBtn = screen.getByRole("button", { name: /^cancel$/i });
    expect(document.activeElement).toBe(cancelBtn);

    fireEvent.click(screen.getByRole("button", { name: /^erase credentials$/i }));

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent(
        /removed locally stored credential data/i,
      );
    });

    expect(localStorage.getItem(STORAGE_KEYS.CREDENTIALS)).toBeNull();
    expect(localStorage.getItem(STORAGE_KEYS.WALLET_ID)).toBe("freighter");
    expect(localStorage.getItem(STORAGE_KEYS.THEME)).toBe("dark");
    expect(toastMock.success).toHaveBeenCalledOnce();
    expect(onErased).toHaveBeenCalledOnce();

    // Done button closes dialog and restores focus to trigger
    fireEvent.click(screen.getByRole("button", { name: /^done$/i }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on Cancel and Escape without erasing credentials", () => {
    localStorage.setItem(STORAGE_KEYS.CREDENTIALS, "encrypted");

    render(<CredentialErasurePanel />);
    const trigger = screen.getByRole("button", { name: /erase locally stored credentials/i });

    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
    expect(localStorage.getItem(STORAGE_KEYS.CREDENTIALS)).toBe("encrypted");

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(localStorage.getItem(STORAGE_KEYS.CREDENTIALS)).toBe("encrypted");
  });

  it("surfaces error feedback in the live region and toast when erasure fails", async () => {
    vi.spyOn(erasureModule, "eraseCredentials").mockResolvedValue({
      success: false,
      locationsRemoved: 0,
      memoryLocked: false,
      perLocation: {},
      failures: [
        {
          key: STORAGE_KEYS.CREDENTIALS,
          storage: "localStorage",
          error: "Browser localStorage is unavailable.",
        },
      ],
      message: "Browser storage is unavailable. Locally stored credentials may still remain.",
    });

    render(<CredentialErasurePanel />);
    fireEvent.click(screen.getByRole("button", { name: /erase locally stored credentials/i }));
    fireEvent.click(screen.getByRole("button", { name: /^erase credentials$/i }));

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent(/browser storage is unavailable/i);
    });

    expect(toastMock.error).toHaveBeenCalledWith(
      "Browser storage is unavailable. Locally stored credentials may still remain.",
    );
    // Dialog remains open so the holder sees the error and can retry or cancel
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });
});
