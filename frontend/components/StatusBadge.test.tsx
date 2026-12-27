import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { StatusBadge, type CredentialStatus } from "./StatusBadge";

// ── helpers ───────────────────────────────────────────────────────────────────

function renderBadge(status: CredentialStatus, props: Partial<{ label: string; className: string }> = {}) {
  return render(<StatusBadge status={status} {...props} />);
}

// ── default label rendering ───────────────────────────────────────────────────

describe("StatusBadge — default labels", () => {
  it('renders "Active" for status active', () => {
    renderBadge("active");
    expect(screen.getByText("Active")).toBeInTheDocument();
  });

  it('renders "Revoked" for status revoked', () => {
    renderBadge("revoked");
    expect(screen.getByText("Revoked")).toBeInTheDocument();
  });

  it('renders "Expired" for status expired', () => {
    renderBadge("expired");
    expect(screen.getByText("Expired")).toBeInTheDocument();
  });

  it('renders "Pending" for status pending', () => {
    renderBadge("pending");
    expect(screen.getByText("Pending")).toBeInTheDocument();
  });
});

// ── label override ────────────────────────────────────────────────────────────

describe("StatusBadge — label override", () => {
  it("renders the custom label instead of the default", () => {
    renderBadge("active", { label: "Verified & Active" });
    expect(screen.getByText("Verified & Active")).toBeInTheDocument();
    expect(screen.queryByText("Active")).not.toBeInTheDocument();
  });

  it("accepts a localised label for revoked", () => {
    renderBadge("revoked", { label: "Révoqué" });
    expect(screen.getByText("Révoqué")).toBeInTheDocument();
  });
});

// ── accessible attributes ─────────────────────────────────────────────────────

describe("StatusBadge — accessibility", () => {
  it("sets data-status to the status value for each state", () => {
    const statuses: CredentialStatus[] = ["active", "revoked", "expired", "pending"];
    for (const status of statuses) {
      const { container, unmount } = render(<StatusBadge status={status} />);
      const badge = container.firstElementChild as HTMLElement;
      expect(badge.dataset.status).toBe(status);
      unmount();
    }
  });

  it("renders the dot with aria-hidden=true", () => {
    renderBadge("active");
    const dot = document.querySelector(".badge-dot");
    expect(dot).not.toBeNull();
    expect(dot).toHaveAttribute("aria-hidden", "true");
  });

  it("never relies on color alone — text label is always present", () => {
    const statuses: CredentialStatus[] = ["active", "revoked", "expired", "pending"];
    for (const status of statuses) {
      const { container, unmount } = render(<StatusBadge status={status} />);
      // The badge must have non-empty text content beyond the decorative dot
      const badge = container.firstElementChild as HTMLElement;
      const textContent = badge.textContent ?? "";
      expect(textContent.trim().length).toBeGreaterThan(0);
      unmount();
    }
  });

  it("renders as a <span> element", () => {
    renderBadge("active");
    const badge = screen.getByText("Active").closest("span");
    expect(badge?.tagName).toBe("SPAN");
  });
});

// ── className prop ────────────────────────────────────────────────────────────

describe("StatusBadge — className", () => {
  it("appends the provided className to the root element", () => {
    const { container } = render(<StatusBadge status="active" className="ml-2 custom-class" />);
    const badge = container.firstElementChild as HTMLElement;
    expect(badge.classList.contains("badge")).toBe(true);
    expect(badge.classList.contains("ml-2")).toBe(true);
    expect(badge.classList.contains("custom-class")).toBe(true);
  });

  it("omits extra classes when className is not provided", () => {
    const { container } = render(<StatusBadge status="active" />);
    const badge = container.firstElementChild as HTMLElement;
    expect(badge.classList.contains("badge")).toBe(true);
    // Should only have the 'badge' class — no empty class attribute artefact
    expect(badge.className.trim()).toBe("badge");
  });
});

// ── inline styles (WCAG color tokens) ────────────────────────────────────────

describe("StatusBadge — inline style tokens", () => {
  it("applies green accent token for active status", () => {
    const { container } = render(<StatusBadge status="active" />);
    const badge = container.firstElementChild as HTMLElement;
    expect(badge.style.color).toBe("var(--accent)");
  });

  it("applies warning token for pending status", () => {
    const { container } = render(<StatusBadge status="pending" />);
    const badge = container.firstElementChild as HTMLElement;
    expect(badge.style.color).toBe("var(--warn)");
  });

  it("applies danger token for revoked status", () => {
    const { container } = render(<StatusBadge status="revoked" />);
    const badge = container.firstElementChild as HTMLElement;
    expect(badge.style.color).toBe("var(--danger)");
  });

  it("applies danger token for expired status", () => {
    const { container } = render(<StatusBadge status="expired" />);
    const badge = container.firstElementChild as HTMLElement;
    expect(badge.style.color).toBe("var(--danger)");
  });
});
