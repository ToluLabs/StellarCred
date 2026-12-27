import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { LoadingSkeleton } from "./LoadingSkeleton";

describe("LoadingSkeleton", () => {
  it("renders 3 placeholder rows by default", () => {
    render(<LoadingSkeleton />);

    expect(screen.getAllByTestId("loading-skeleton-row")).toHaveLength(3);
  });

  it("renders the requested number of rows", () => {
    render(<LoadingSkeleton rows={5} />);

    expect(screen.getAllByTestId("loading-skeleton-row")).toHaveLength(5);
  });

  it("uses the pulse styling for each placeholder row", () => {
    render(<LoadingSkeleton rows={2} />);

    for (const row of screen.getAllByTestId("loading-skeleton-row")) {
      expect(row.className).toContain("animate-pulse");
    }
  });

  it("exposes a status role with a default aria-label", () => {
    render(<LoadingSkeleton />);

    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("aria-label", "Loading");
    expect(status).toHaveAttribute("aria-busy", "true");
  });

  it("uses a custom label for screen readers", () => {
    render(<LoadingSkeleton rows={1} label="Loading credential details" />);

    expect(screen.getByRole("status")).toHaveAttribute("aria-label", "Loading credential details");
  });

  it("hides the decorative rows from assistive technology", () => {
    render(<LoadingSkeleton rows={2} />);

    for (const row of screen.getAllByTestId("loading-skeleton-row")) {
      expect(row).toHaveAttribute("aria-hidden", "true");
    }
  });
});
