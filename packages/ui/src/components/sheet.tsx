import { cn } from "@reluxury/ui/lib/utils";
import { cva } from "class-variance-authority";
import type { VariantProps } from "class-variance-authority";
import { X } from "lucide-react";
import * as React from "react";
import { createPortal } from "react-dom";

const sheetVariants = cva(
  "fixed z-10 gap-4 bg-background p-6 shadow-lg transition ease-in-out data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:duration-300 data-[state=open]:duration-500",
  {
    defaultVariants: {
      side: "right",
    },
    variants: {
      side: {
        bottom:
          "inset-x-0 bottom-0 border-t data-[state=closed]:slide-out-to-bottom data-[state=open]:slide-in-from-bottom",
        left: "inset-y-0 left-0 h-dvh min-h-dvh w-3/4 border-r data-[state=closed]:slide-out-to-left data-[state=open]:slide-in-from-left sm:max-w-sm",
        right:
          "inset-y-0 right-0 h-dvh min-h-dvh w-3/4 border-l data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right sm:max-w-sm",
        top: "inset-x-0 top-0 border-b data-[state=closed]:slide-out-to-top data-[state=open]:slide-in-from-top",
      },
    },
  }
);

interface SheetContextValue {
  contentId: string;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  setContentId: (id: string) => void;
}

const SheetContext = React.createContext<SheetContextValue | undefined>(
  undefined
);

function useSheet() {
  const context = React.useContext(SheetContext);
  if (!context) {
    throw new Error("useSheet must be used within a Sheet");
  }
  return context;
}

interface SheetProps {
  children: React.ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  defaultOpen?: boolean;
}

function Sheet({
  children,
  open: controlledOpen,
  onOpenChange,
  defaultOpen = false,
}: SheetProps) {
  const generatedId = React.useId();
  const [contentId, setContentId] = React.useState(generatedId);
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = onOpenChange ?? setUncontrolledOpen;

  return (
    <SheetContext.Provider
      value={{ contentId, onOpenChange: setOpen, open, setContentId }}
    >
      {children}
    </SheetContext.Provider>
  );
}

function SheetTrigger({
  children,
  asChild,
}: {
  children: React.ReactNode;
  asChild?: boolean;
}) {
  const { contentId, onOpenChange, open } = useSheet();

  if (asChild && React.isValidElement(children)) {
    const child = children as React.ReactElement<{
      "aria-controls"?: string;
      "aria-expanded"?: boolean;
      "aria-haspopup"?: "dialog";
      onClick?: (event: React.MouseEvent<HTMLElement>) => void;
    }>;
    return React.cloneElement(child, {
      "aria-controls": child.props["aria-controls"] ?? contentId,
      "aria-expanded": open,
      "aria-haspopup": "dialog",
      onClick: (event: React.MouseEvent<HTMLElement>) => {
        child.props.onClick?.(event);
        onOpenChange(true);
      },
    });
  }

  return (
    <button
      type="button"
      aria-controls={contentId}
      aria-expanded={open}
      aria-haspopup="dialog"
      onClick={() => onOpenChange(true)}
    >
      {children}
    </button>
  );
}

interface SheetContentProps extends VariantProps<typeof sheetVariants> {
  ariaLabel?: string;
  children: React.ReactNode;
  className?: string;
  id?: string;
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "textarea:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

function SheetContent({
  ariaLabel: label = "Menu",
  children,
  className,
  id,
  side = "right",
}: SheetContentProps) {
  const { contentId, onOpenChange, open, setContentId } = useSheet();
  const generatedId = React.useId();
  const panelId = id ?? contentId ?? generatedId;
  const panelRef = React.useRef<HTMLDivElement>(null);
  const closeButtonRef = React.useRef<HTMLButtonElement>(null);
  const onOpenChangeRef = React.useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  React.useEffect(() => {
    if (id) {
      setContentId(id);
    }
  }, [id, setContentId]);

  React.useEffect(() => {
    if (!open) {
      return;
    }

    const previouslyFocused = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButtonRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onOpenChangeRef.current(false);
        return;
      }
      if (event.key !== "Tab") {
        return;
      }
      const panel = panelRef.current;
      if (!panel) {
        return;
      }
      const focusable = [
        ...panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      ].filter((element) => !element.hasAttribute("hidden"));
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const active = document.activeElement as HTMLElement | null;
      // Move focus explicitly instead of relying on the browser's native tab
      // order. WebKit on macOS skips links during Tab navigation by default,
      // which lets focus escape the dialog and makes the trap miss links.
      const currentIndex = active ? focusable.indexOf(active) : -1;
      const step = event.shiftKey ? -1 : 1;
      let nextIndex = 0;
      if (currentIndex === -1) {
        nextIndex = event.shiftKey ? focusable.length - 1 : 0;
      } else {
        nextIndex = (currentIndex + step + focusable.length) % focusable.length;
      }
      event.preventDefault();
      focusable[nextIndex]?.focus();
    };
    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      previouslyFocused?.focus?.();
      if (document.activeElement === document.body) {
        document
          .querySelector<HTMLElement>(`[aria-controls="${panelId}"]`)
          ?.focus();
      }
    };
  }, [open, panelId]);

  if (!open) {
    return null;
  }

  if (typeof document === "undefined") {
    return null;
  }

  const closeLabel = `Close ${label.toLowerCase()}`;

  return createPortal(
    <div className="fixed inset-0 z-50" data-sheet-root="">
      <div
        aria-hidden="true"
        tabIndex={-1}
        className="absolute inset-0 z-0 h-full w-full cursor-default bg-black/65 backdrop-blur-sm"
        onClick={() => onOpenChange(false)}
      />
      <div
        ref={panelRef}
        id={panelId}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        data-state="open"
        className={cn(sheetVariants({ side }), className)}
      >
        <div className="sticky top-0 z-20 flex justify-end bg-inherit p-3">
          <button
            ref={closeButtonRef}
            type="button"
            aria-label={closeLabel}
            onClick={() => onOpenChange(false)}
            className="inline-flex h-10 w-10 items-center justify-center rounded-full border border-gold/20 bg-background text-foreground transition-colors hover:border-gold/50 hover:text-gold focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:ring-offset-background"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body
  );
}

export { Sheet, SheetTrigger, SheetContent, sheetVariants };
