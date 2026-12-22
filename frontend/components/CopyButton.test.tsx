import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CopyButton from "./CopyButton";

describe("CopyButton", () => {
  const writeTextMock = vi.fn<(text: string) => Promise<void>>();

  beforeEach(() => {
    vi.useFakeTimers();
    writeTextMock.mockReset();
    writeTextMock.mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("copies the value to clipboard and announces copied state", async () => {
    const stellarKey = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBHF2";
    render(<CopyButton value={stellarKey} label="Copy public key" />);

    const button = screen.getByRole("button", { name: "Copy public key" });
    expect(button).toHaveTextContent("Copy public key");

    const liveRegion = document.querySelector('[aria-live="polite"]');
    expect(liveRegion).toBeInTheDocument();
    expect(liveRegion).toHaveTextContent("");

    await act(async () => {
      fireEvent.click(button);
    });

    expect(writeTextMock).toHaveBeenCalledTimes(1);
    expect(writeTextMock).toHaveBeenCalledWith(stellarKey);
    expect(button).toHaveAttribute("aria-label", "Copied to clipboard");
    expect(button).toHaveTextContent("Copied");
    expect(liveRegion).toHaveTextContent("Copied");
  });

  it("resets copied state after default resetMs (2000ms)", async () => {
    render(<CopyButton value="cred-123" label="Copy ID" />);

    const button = screen.getByRole("button", { name: "Copy ID" });
    const liveRegion = document.querySelector('[aria-live="polite"]');

    await act(async () => {
      fireEvent.click(button);
    });

    expect(button).toHaveTextContent("Copied");
    expect(liveRegion).toHaveTextContent("Copied");

    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(button).toHaveTextContent("Copied");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(button).toHaveTextContent("Copy ID");
    expect(button).toHaveAttribute("aria-label", "Copy ID");
    expect(liveRegion).toHaveTextContent("");
  });

  it("respects a custom resetMs duration", async () => {
    render(<CopyButton value="cred-456" resetMs={500} />);

    const button = screen.getByRole("button", { name: "Copy to clipboard" });

    await act(async () => {
      fireEvent.click(button);
    });

    expect(button).toHaveAttribute("aria-label", "Copied to clipboard");

    act(() => {
      vi.advanceTimersByTime(500);
    });

    expect(button).toHaveAttribute("aria-label", "Copy to clipboard");
  });

  it("cleans up active timeout on unmount", async () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    const { unmount } = render(<CopyButton value="cred-789" />);

    const button = screen.getByRole("button", { name: "Copy to clipboard" });
    await act(async () => {
      fireEvent.click(button);
    });

    unmount();
    expect(clearTimeoutSpy).toHaveBeenCalled();
    clearTimeoutSpy.mockRestore();
  });
});
