// @vitest-environment jsdom
import {
  Sheet,
  SheetContent,
  SheetTrigger,
} from "@reluxury/ui/components/sheet";
import { fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { describe, expect, it } from "vitest";

function TestSheet() {
  const [open, setOpen] = React.useState(false);
  return (
    <div style={{ backdropFilter: "blur(8px)" }}>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>
          <button type="button" aria-controls="test-menu">
            Open menu
          </button>
        </SheetTrigger>
        <SheetContent
          id="test-menu"
          ariaLabel="Test navigation"
          side="left"
          className="bg-[#0a0a0a]"
        >
          <a href="/events">Workshops</a>
        </SheetContent>
      </Sheet>
    </div>
  );
}

describe("Sheet", () => {
  it("portals outside clipped ancestors, locks scroll, and closes with Escape", () => {
    const { container } = render(<TestSheet />);
    const trigger = screen.getByRole("button", { name: "Open menu" });

    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "Test navigation" });
    expect(dialog).toBeInTheDocument();
    expect(container.contains(dialog)).toBe(false);
    expect(document.body.style.overflow).toBe("hidden");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByRole("button", { name: "Close test navigation" })
    ).toHaveFocus();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe("");
    expect(trigger).toHaveFocus();
  });

  it("closes from the accessible close button and the overlay", () => {
    const { container } = render(<TestSheet />);
    fireEvent.click(screen.getByRole("button", { name: "Open menu" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Close test navigation" })
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open menu" }));
    const overlay = container.ownerDocument.querySelector(
      '[data-sheet-root] > [aria-hidden="true"]'
    );
    expect(overlay).not.toBeNull();
    if (overlay) {
      fireEvent.click(overlay);
    }
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps Tab focus inside the dialog", () => {
    render(<TestSheet />);
    fireEvent.click(screen.getByRole("button", { name: "Open menu" }));
    const close = screen.getByRole("button", { name: "Close test navigation" });
    const link = screen.getByRole("link", { name: "Workshops" });
    expect(close).toHaveFocus();
    // Forward Tab from the first control advances to the next focusable
    // explicitly, independent of native WebKit tab order.
    fireEvent.keyDown(document, { key: "Tab" });
    expect(link).toHaveFocus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(close).toHaveFocus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(link).toHaveFocus();
    // Shift+Tab from the first control wraps to the last focusable.
    close.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(link).toHaveFocus();
  });
});
