export function startPowerButtonStyles(customizeResources = true): () => void {
  const style = document.createElement("style");
  style.dataset.freelensPower = "button-styles";
  const scope =
    ":is(.freelens-power-preferences, .freelens-power-dashboard, .power-dashboard-dialog, .power-ai-panel, .power-ai-overview-actions)";
  const controls = `:root ${scope} :is(button, .Button), :root .power-dashboard-card-header a, :root .freelens-power-settings-icon`;
  const hover = `:root ${scope} :is(button, .Button):not(:disabled):not(.disabled):hover, :root .power-dashboard-card-header a:hover, :root .freelens-power-settings-icon:hover`;
  const resources = customizeResources ? ".AddRemoveButtons .Button:is(.remove-button, .add-button), " : "";
  const closeSettings = '.SettingLayout [class*="close-button-module__closeButton--"]';
  const square = `:root :is(${resources}.power-node-bulk-floating .Button.power-node-bulk-fab, .power-catalog-disconnect-button, .CatalogAddButton .MuiFab-root, ${closeSettings})`;
  const floating = `:is(${square}, :root .power-ai-launcher)`;
  const disabled = ':disabled, .disabled, .Mui-disabled, [aria-disabled="true"]';
  const enabledFloating = `${floating}:not(${disabled})`;
  style.textContent = `
    ${controls} { transition: background-color 160ms ease, color 160ms ease, border-color 160ms ease, box-shadow 160ms ease, transform 160ms ease; }
    ${hover} { background-color: color-mix(in srgb, var(--contentColor) 88%, var(--textColorPrimary) 12%); color: var(--textColorAccent); border-color: var(--borderColor); }
    :root ${scope} .Button.primary:not(.disabled):hover { background-color: color-mix(in srgb, var(--primary) 88%, white 12%); }
    :root .power-dashboard-card-header a, :root .freelens-power-settings-icon { border-radius: 6px; }
    ${customizeResources ? ":root .AddRemoveButtons:has(> .Button:is(.remove-button, .add-button)), " : ""}:root .power-node-bulk-floating { margin-right: 16px; }
    ${square} { display: inline-flex; width: 38px; min-width: 38px; padding: 0; }
    ${floating} {
      box-sizing: border-box;
      height: 38px;
      min-height: 38px;
      cursor: pointer;
      align-items: center;
      justify-content: center;
      border: 1px solid color-mix(in srgb, var(--borderColor) 75%, var(--textColorSecondary) 25%);
      border-radius: 6px;
      background: var(--contentColor);
      color: var(--textColorSecondary) !important;
      box-shadow: none;
      transition: background-color 160ms ease, color 160ms ease, border-color 160ms ease, opacity 160ms ease, transform 160ms ease;
    }
    ${square} :is(.Icon, .MuiSvgIcon-root) { --size: 18px; width: 18px; height: 18px; font-size: 18px; }
    ${floating}:is(${closeSettings}) { display: flex; }
    :root ${closeSettings} > .Icon { color: inherit; opacity: 1; }
    ${floating}:is(${disabled}) { opacity: 0.45; cursor: default; }
    :root .CatalogAddButton .MuiFab-root > .MuiTouchRipple-root { display: none; }
    ${enabledFloating}:is(:hover, :focus-visible, .Mui-focusVisible) {
      border-color: var(--textColorAccent);
      color: var(--textColorAccent) !important;
      background: color-mix(in srgb, var(--contentColor) 92%, var(--primary) 8%);
    }
    ${enabledFloating}:active { background: color-mix(in srgb, var(--contentColor) 84%, var(--primary) 16%); }
    ${enabledFloating}:is(.power-node-bulk-fab, .MuiSpeedDial-fab)[aria-expanded=true] { border-color: var(--primary); }
    ${floating}:is(:focus-visible, .Mui-focusVisible) { outline: 2px solid var(--primary); outline-offset: 2px; }
    @media (prefers-reduced-motion: reduce) { ${floating} { transition: none; } }
    @media (prefers-reduced-motion: reduce) { ${controls} { transition: none; } }
  `;
  document.head.append(style);
  return () => style.remove();
}
