import { describe, it, expect, vi } from "vitest";
import { useRef, useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import ConfirmDialog from "./ConfirmDialog";

function renderDialog(props = {}) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  const utils = render(
    <ConfirmDialog open title="¿Borrar?" message="No se puede deshacer." onConfirm={onConfirm} onCancel={onCancel} {...props} />
  );
  return { ...utils, onConfirm, onCancel };
}

// A page with an opener button, like the real callers.
function Harness({ removeOpenerOnConfirm = false, onConfirmSpy = () => {} }) {
  const [open, setOpen] = useState(false);
  const [openerGone, setOpenerGone] = useState(false);
  const fallbackRef = useRef(null);
  return (
    <>
      {!openerGone && <button onClick={() => setOpen(true)}>Borrar fila</button>}
      <h2 tabIndex={-1} ref={fallbackRef}>Lista</h2>
      <ConfirmDialog
        open={open}
        title="¿Borrar?"
        confirmLabel="Borrar"
        destructive
        returnFocusRef={fallbackRef}
        onCancel={() => setOpen(false)}
        onConfirm={() => {
          onConfirmSpy();
          if (removeOpenerOnConfirm) setOpenerGone(true);
          setOpen(false);
        }}
      />
    </>
  );
}

describe("ConfirmDialog", () => {
  it("renders nothing when closed", () => {
    render(<ConfirmDialog open={false} title="x" onConfirm={() => {}} onCancel={() => {}} />);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("is a labelled modal alertdialog with focus on Cancel", () => {
    renderDialog();
    const dialog = screen.getByRole("alertdialog", { name: "¿Borrar?" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleDescription("No se puede deshacer.");
    // Enter must never trigger the action by accident
    expect(screen.getByRole("button", { name: "Cancelar" })).toHaveFocus();
  });

  it("calls onConfirm / onCancel from its buttons", async () => {
    const user = userEvent.setup();
    const { onConfirm, onCancel } = renderDialog({ confirmLabel: "Sí, borrar" });
    await user.click(screen.getByRole("button", { name: "Sí, borrar" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("cancels with Escape", async () => {
    const user = userEvent.setup();
    const { onCancel, onConfirm } = renderDialog();
    await user.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("cancels on a backdrop click but not on a click inside the dialog", async () => {
    const user = userEvent.setup();
    const { onCancel, container } = renderDialog();
    await user.click(screen.getByRole("heading", { name: "¿Borrar?" }));
    expect(onCancel).not.toHaveBeenCalled();
    await user.click(container.querySelector(".confirm-backdrop"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("can't be dismissed while busy", async () => {
    const user = userEvent.setup();
    const { onCancel, container } = renderDialog({ busy: true });
    await user.keyboard("{Escape}");
    await user.click(container.querySelector(".confirm-backdrop"));
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Cancelar" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Confirmar" })).toBeDisabled();
  });

  it("uses the danger style for destructive actions", () => {
    renderDialog({ destructive: true });
    expect(screen.getByRole("button", { name: "Confirmar" })).toHaveClass("confirm-danger");
  });

  it("keeps Tab inside the dialog", async () => {
    const user = userEvent.setup();
    // Focusable page content around the dialog, which Tab must not reach
    render(
      <>
        <button>Antes</button>
        <ConfirmDialog open title="x" onConfirm={() => {}} onCancel={() => {}} />
        <button>Después</button>
      </>
    );
    const cancel = screen.getByRole("button", { name: "Cancelar" });
    const confirm = screen.getByRole("button", { name: "Confirmar" });
    await user.tab();
    expect(confirm).toHaveFocus();
    await user.tab();
    expect(cancel).toHaveFocus();
    await user.tab({ shift: true });
    expect(confirm).toHaveFocus();
    await user.tab({ shift: true });
    expect(cancel).toHaveFocus();
    await user.tab({ shift: true });
    expect(confirm).toHaveFocus();
  });

  it("locks page scroll while open and restores it on close", () => {
    document.body.style.overflow = "auto";
    const { rerender } = render(<ConfirmDialog open title="x" onConfirm={() => {}} onCancel={() => {}} />);
    expect(document.body.style.overflow).toBe("hidden");
    rerender(<ConfirmDialog open={false} title="x" onConfirm={() => {}} onCancel={() => {}} />);
    expect(document.body.style.overflow).toBe("auto");
    document.body.style.overflow = "";
  });

  it("returns focus to the opener when closed", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "Borrar fila" });
    await user.click(opener);
    expect(screen.getByRole("button", { name: "Cancelar" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it("moves focus to returnFocusRef when the opener is gone after confirming", async () => {
    const user = userEvent.setup();
    const spy = vi.fn();
    render(<Harness removeOpenerOnConfirm onConfirmSpy={spy} />);
    await user.click(screen.getByRole("button", { name: "Borrar fila" }));
    await user.click(screen.getByRole("button", { name: "Borrar" }));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Borrar fila" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Lista" })).toHaveFocus();
  });
});
