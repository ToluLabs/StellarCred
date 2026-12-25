"use client";

import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * useEscapeKey
 *
 * Invokes `onEscape` when the user presses the Escape key, while `enabled`
 * is true. Designed for closing modals, drawers, and other overlay elements.
 *
 * The keydown listener is attached to `window` only when `enabled` is true
 * and removed immediately when `enabled` becomes false or the component
 * unmounts — no stale listeners are left behind.
 *
 * The `onEscape` reference is kept in a ref so callers can pass an inline
 * arrow function without causing the effect to re-register on every render.
 *
 * @param onEscape  Callback to invoke when Escape is pressed.
 * @param enabled   Whether the listener is active. Defaults to `true`.
 *
 * @example
 * ```tsx
 * function Modal({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
 *   useEscapeKey(onClose, isOpen);
 *   // ...
 * }
 * ```
 */
export function useEscapeKey(onEscape: () => void, enabled = true): void {
  // Keep the latest callback in a ref so the effect only re-runs when
  // `enabled` changes, not on every render where `onEscape` is re-created.
  const onEscapeRef = useRef(onEscape);
  useLayoutEffect(() => {
    onEscapeRef.current = onEscape;
  });

  useEffect(() => {
    if (!enabled) return;

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        onEscapeRef.current();
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [enabled]);
}
