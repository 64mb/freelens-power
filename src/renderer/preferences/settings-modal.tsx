import { Renderer } from "@freelensapp/extensions";
import { type ReactNode, useEffect, useState } from "react";

export function SettingsModal({
  id,
  title,
  onClose,
  children,
  width = 560,
  guardClose = false,
}: {
  id: string;
  title: string;
  onClose: () => void;
  children: ReactNode;
  width?: number;
  guardClose?: boolean;
}) {
  const [dialogGeneration, setDialogGeneration] = useState(0);
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (
        guardClose &&
        event.target instanceof Element &&
        event.target
          .closest(".monaco-editor")
          ?.querySelector(".find-widget.visible, .suggest-widget.visible, .monaco-hover")
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    const closeOnBackdrop = (event: MouseEvent) => {
      if (!guardClose || !(event.target instanceof HTMLElement) || event.target.dataset.testid !== `${id}-modal`)
        return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    document.addEventListener("keydown", closeOnEscape, true);
    document.addEventListener("click", closeOnBackdrop, true);
    return () => {
      document.removeEventListener("keydown", closeOnEscape, true);
      document.removeEventListener("click", closeOnBackdrop, true);
    };
  }, [onClose, guardClose, id]);
  return (
    <Renderer.Component.Dialog
      key={guardClose ? dialogGeneration : undefined}
      isOpen
      pinned={guardClose}
      data-testid={`${id}-modal`}
      close={() => {
        if (guardClose) setDialogGeneration((value) => value + 1);
        onClose();
      }}
      modal
      className="power-dashboard-dialog power-settings-dialog"
    >
      <style>{`
        .Dialog.power-settings-dialog { background: rgb(0 0 0 / 55%); z-index: 12000; }
        .power-settings-dialog > .dialog-content { border-radius: 8px; background: var(--contentColor); border: 1px solid var(--borderColor); box-shadow: 0 20px 70px rgb(0 0 0 / 45%); overflow: visible; }
        .power-settings-dialog .power-ai-prompt { width: 100%; min-height: 120px; max-height: 260px; field-sizing: content; overflow-y: auto; padding: 12px; box-sizing: border-box; border: 1px solid var(--borderFaintColor); border-radius: 8px; background: var(--contentColor); color: var(--textColorPrimary); font: inherit; resize: none; }
        .power-settings-dialog .power-ai-prompt:focus { outline: 1px solid var(--primary); border-color: var(--primary); }
        .power-settings-dialog .power-dashboard-selector-editor { display: grid; gap: 12px; }
        .power-settings-dialog .power-dashboard-selector-field { display: flex; align-items: center; gap: 8px; }
        .power-settings-dialog .power-settings-row .Input > .input-area { box-sizing: border-box; min-height: 32px; border: 1px solid var(--borderColor); border-radius: 6px; padding: 0 9px; background: var(--contentColor); }
        .power-settings-dialog .power-settings-row .Input > .input-area:focus-within { border-color: var(--primary); box-shadow: 0 0 0 1px var(--primary); }
        .power-settings-dialog .power-settings-row .Input > .input-area:has([aria-invalid=true]):not(:focus-within) { border-color: var(--colorError); }
        .power-settings-dialog .power-settings-row .Select__control { min-height: 32px; border-radius: 6px; }
        .power-settings-dialog .power-dashboard-selector-input { flex: 1; min-width: 0; }
        .power-settings-dialog .power-dashboard-selector-input input { font-family: var(--font-monospace, monospace); }
        .power-settings-dialog button.power-settings-icon-action { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; min-width: 30px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--textColorSecondary); cursor: pointer; transition: color 160ms ease, background-color 160ms ease; }
        .power-settings-dialog button.power-settings-icon-action:disabled { opacity: .45; cursor: default; }
        .power-settings-dialog button.power-settings-icon-action:hover:not(:disabled) { color: var(--primary); background: color-mix(in srgb, var(--primary) 10%, transparent); }
        .power-settings-dialog button.power-settings-icon-action:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
        @media (max-width: 600px) { .power-settings-dialog .power-settings-row { align-items: stretch !important; flex-direction: column; gap: 8px !important; } .power-settings-dialog .power-settings-row > div { width: 100% !important; } }
      `}</style>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-heading`}
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(0, 1fr)",
          gap: 16,
          padding: "clamp(16px, calc(5vh - 20px), 24px) 24px",
          width,
          boxSizing: "border-box",
          maxWidth: "calc(100vw - 48px)",
          maxHeight: "calc(100vh - 48px)",
          overflow: "auto",
          overflowWrap: "anywhere",
        }}
      >
        <h2 id={`${id}-heading`} style={{ margin: 0 }}>
          {title}
        </h2>
        {children}
      </div>
    </Renderer.Component.Dialog>
  );
}

export function SettingsField({ id, label, children }: { id: string; label: ReactNode; children: ReactNode }) {
  return (
    <div
      className="power-settings-row"
      style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 20 }}
    >
      <label htmlFor={id}>{label}</label>
      <div style={{ width: 340, minWidth: 0, maxWidth: "100%", flexShrink: 0 }}>{children}</div>
    </div>
  );
}
