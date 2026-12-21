import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EMPTY_SEARCH_DESCRIPTION,
  DEFAULT_EMPTY_SEARCH_TITLE,
  DEFAULT_RESET_LABEL,
  EmptySearchState,
} from "@/components/EmptySearchState";

describe("EmptySearchState", () => {
  it("renders default title and description without a reset button when onReset is omitted", () => {
    render(<EmptySearchState />);

    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: DEFAULT_EMPTY_SEARCH_TITLE }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(DEFAULT_EMPTY_SEARCH_DESCRIPTION),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("renders custom title, description, resetLabel, and className", () => {
    const onReset = vi.fn();

    render(
      <EmptySearchState
        title="No KYC credentials"
        description="Clear the issuer filter to view all items."
        resetLabel="Clear all filters"
        className="custom-empty-state"
        onReset={onReset}
      />,
    );

    const statusRegion = screen.getByRole("status");
    expect(statusRegion).toHaveClass("custom-empty-state");
    expect(
      screen.getByRole("heading", { name: "No KYC credentials" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Clear the issuer filter to view all items."),
    ).toBeInTheDocument();

    const button = screen.getByRole("button", { name: "Clear all filters" });
    expect(button).toHaveAttribute("type", "button");
    expect(button.className).toContain("focus-visible:outline");
  });

  it("invokes onReset when the reset button is clicked", () => {
    const onReset = vi.fn();

    render(<EmptySearchState onReset={onReset} />);

    const button = screen.getByRole("button", { name: DEFAULT_RESET_LABEL });
    fireEvent.click(button);

    expect(onReset).toHaveBeenCalledTimes(1);
  });
});
