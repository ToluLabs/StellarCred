import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { EncryptedBackupModal } from "../EncryptedBackupModal";

const mockCreateEncryptedBackup = vi.fn();
const mockDownloadBackup = vi.fn();
const mockRestoreEncryptedBackup = vi.fn();

vi.mock("@/lib/backup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backup")>();
  return {
    ...actual,
    createEncryptedBackup: (...args: unknown[]) => mockCreateEncryptedBackup(...args),
    downloadBackup: (...args: unknown[]) => mockDownloadBackup(...args),
    restoreEncryptedBackup: (...args: unknown[]) => mockRestoreEncryptedBackup(...args),
  };
});

describe("EncryptedBackupModal (#1043)", () => {
  beforeEach(() => {
    mockCreateEncryptedBackup.mockReset();
    mockDownloadBackup.mockReset();
    mockRestoreEncryptedBackup.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("validates passphrase length and confirmation match before exporting", async () => {
    render(<EncryptedBackupModal hasCredentials={true} onClose={vi.fn()} />);

    const exportBtn = screen.getByRole("button", { name: /Download encrypted vault/i });
    fireEvent.click(exportBtn);
    expect(await screen.findByRole("alert")).toHaveTextContent(/Passphrase must not be empty/i);

    const passInput = screen.getByPlaceholderText("Enter a strong passphrase");
    const confirmInput = screen.getByPlaceholderText("Re-enter passphrase");

    fireEvent.change(passInput, { target: { value: "correct horse battery staple" } });
    fireEvent.change(confirmInput, { target: { value: "different passphrase here" } });
    fireEvent.click(exportBtn);

    expect(await screen.findByRole("alert")).toHaveTextContent(/Passphrases do not match/i);
    expect(mockCreateEncryptedBackup).not.toHaveBeenCalled();
  });

  it("encrypts and downloads the vault when passphrases match", async () => {
    const fakeBackup = {
      version: 3,
      kdf: "PBKDF2-SHA256",
      iterations: 600_000,
      salt: "abc",
      iv: "def",
      ciphertext: "ghi",
      credentialCount: 2,
    };
    mockCreateEncryptedBackup.mockResolvedValueOnce(fakeBackup);

    render(<EncryptedBackupModal hasCredentials={true} onClose={vi.fn()} />);

    fireEvent.change(screen.getByPlaceholderText("Enter a strong passphrase"), {
      target: { value: "correct horse battery staple" },
    });
    fireEvent.change(screen.getByPlaceholderText("Re-enter passphrase"), {
      target: { value: "correct horse battery staple" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Download encrypted vault/i }));

    await waitFor(() => {
      expect(mockCreateEncryptedBackup).toHaveBeenCalledWith("correct horse battery staple");
      expect(mockDownloadBackup).toHaveBeenCalledWith(fakeBackup);
    });
    expect(screen.getByRole("status")).toHaveTextContent(/2 credential\(s\)/i);
  });

  it("switches to restore tab, invokes restoreEncryptedBackup, and surfaces errors", async () => {
    const onRestored = vi.fn();
    mockRestoreEncryptedBackup.mockRejectedValueOnce(
      new Error("Wrong passphrase or corrupted backup"),
    );

    render(
      <EncryptedBackupModal hasCredentials={false} onClose={vi.fn()} onRestored={onRestored} />,
    );

    fireEvent.click(screen.getByRole("tab", { name: /Restore vault/i }));

    fireEvent.change(screen.getByPlaceholderText(/\{"version":3/), {
      target: { value: '{"version":3,"salt":"a","iv":"b","ciphertext":"c"}' },
    });
    fireEvent.change(screen.getByPlaceholderText("Enter backup passphrase"), {
      target: { value: "wrong-passphrase" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Decrypt & restore/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Wrong passphrase or corrupted backup/i,
    );
    expect(onRestored).not.toHaveBeenCalled();

    mockRestoreEncryptedBackup.mockResolvedValueOnce({ restoredCount: 3, credentials: [] });
    fireEvent.change(screen.getByPlaceholderText("Enter backup passphrase"), {
      target: { value: "correct horse battery staple" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Decrypt & restore/i }));

    await waitFor(() => {
      expect(onRestored).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole("status")).toHaveTextContent(/Restored 3 credential\(s\)/i);
  });
});
