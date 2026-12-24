import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useEscapeKey } from "./useEscapeKey";

// ── helpers ───────────────────────────────────────────────────────────────────

function pressKey(key: string): void {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  window.dispatchEvent(event);
}

// ── basic invocation ──────────────────────────────────────────────────────────

describe("useEscapeKey — callback invocation", () => {
  it("calls onEscape when Escape is pressed", () => {
    const onEscape = vi.fn();
    renderHook(() => useEscapeKey(onEscape));

    act(() => pressKey("Escape"));

    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it("calls onEscape on each subsequent Escape press", () => {
    const onEscape = vi.fn();
    renderHook(() => useEscapeKey(onEscape));

    act(() => {
      pressKey("Escape");
      pressKey("Escape");
      pressKey("Escape");
    });

    expect(onEscape).toHaveBeenCalledTimes(3);
  });

  it("does not call onEscape for non-Escape keys", () => {
    const onEscape = vi.fn();
    renderHook(() => useEscapeKey(onEscape));

    act(() => {
      pressKey("Enter");
      pressKey("Tab");
      pressKey("ArrowDown");
      pressKey(" ");
      pressKey("a");
      pressKey("Backspace");
    });

    expect(onEscape).not.toHaveBeenCalled();
  });

  it("does not call onEscape for keys that start with 'Esc' but are not 'Escape'", () => {
    const onEscape = vi.fn();
    renderHook(() => useEscapeKey(onEscape));

    // Hypothetical future key name — guard exact string match
    act(() => pressKey("EscapePlus"));

    expect(onEscape).not.toHaveBeenCalled();
  });
});

// ── enabled flag ──────────────────────────────────────────────────────────────

describe("useEscapeKey — enabled flag", () => {
  it("does not call onEscape when enabled is false", () => {
    const onEscape = vi.fn();
    renderHook(() => useEscapeKey(onEscape, false));

    act(() => pressKey("Escape"));

    expect(onEscape).not.toHaveBeenCalled();
  });

  it("starts listening when enabled changes from false to true", () => {
    const onEscape = vi.fn();
    const { rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useEscapeKey(onEscape, enabled),
      { initialProps: { enabled: false } },
    );

    act(() => pressKey("Escape"));
    expect(onEscape).not.toHaveBeenCalled();

    rerender({ enabled: true });

    act(() => pressKey("Escape"));
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it("stops listening when enabled changes from true to false", () => {
    const onEscape = vi.fn();
    const { rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useEscapeKey(onEscape, enabled),
      { initialProps: { enabled: true } },
    );

    act(() => pressKey("Escape"));
    expect(onEscape).toHaveBeenCalledTimes(1);

    rerender({ enabled: false });

    act(() => pressKey("Escape"));
    // Still only 1 — the second press was ignored
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it("defaults enabled to true when the argument is omitted", () => {
    const onEscape = vi.fn();
    renderHook(() => useEscapeKey(onEscape));

    act(() => pressKey("Escape"));

    expect(onEscape).toHaveBeenCalledTimes(1);
  });
});

// ── cleanup on unmount ────────────────────────────────────────────────────────

describe("useEscapeKey — cleanup on unmount", () => {
  it("removes the listener on unmount so Escape no longer fires", () => {
    const onEscape = vi.fn();
    const { unmount } = renderHook(() => useEscapeKey(onEscape));

    act(() => pressKey("Escape"));
    expect(onEscape).toHaveBeenCalledTimes(1);

    unmount();

    act(() => pressKey("Escape"));
    // Listener was removed — still only 1 call
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it("does not add a listener when disabled then unmounts cleanly", () => {
    const onEscape = vi.fn();
    const { unmount } = renderHook(() => useEscapeKey(onEscape, false));

    unmount();

    act(() => pressKey("Escape"));
    expect(onEscape).not.toHaveBeenCalled();
  });
});

// ── callback ref stability ────────────────────────────────────────────────────

describe("useEscapeKey — callback ref stability", () => {
  it("always calls the latest onEscape even when the reference changes between renders", () => {
    const firstCallback = vi.fn();
    const secondCallback = vi.fn();

    // Start with firstCallback
    const { rerender } = renderHook(
      ({ cb }: { cb: () => void }) => useEscapeKey(cb),
      { initialProps: { cb: firstCallback } },
    );

    // Swap to secondCallback without toggling enabled
    rerender({ cb: secondCallback });

    act(() => pressKey("Escape"));

    // The latest callback should have been invoked, not the stale one
    expect(secondCallback).toHaveBeenCalledTimes(1);
    expect(firstCallback).not.toHaveBeenCalled();
  });
});
