// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { startPowerButtonStyles } from "./button-styles";

afterEach(() => document.head.replaceChildren());

it("styles native Create and Remove controls only while resource customization is enabled", () => {
  let stop = startPowerButtonStyles();
  expect(document.head.textContent).toContain(".AddRemoveButtons .Button:is(.remove-button, .add-button)");
  stop();
  stop = startPowerButtonStyles(false);
  expect(document.head.textContent).not.toContain(".AddRemoveButtons");
  expect(document.head.textContent).toContain(".power-ai-launcher");
  stop();
  expect(document.querySelector('[data-freelens-power="button-styles"]')).toBeNull();
});

it("keeps floating controls square across disabled states without changing unrelated MUI buttons", () => {
  const stop = startPowerButtonStyles();
  const host = document.createElement("div");
  host.innerHTML = `
    <div class="CatalogAddButton">
      <button class="MuiFab-root MuiSpeedDial-fab"></button>
      <button class="MuiFab-root MuiSpeedDialAction-fab Mui-disabled"></button>
    </div>
    <div class="AddRemoveButtons"><button class="Button remove-button disabled"></button></div>
    <div class="power-node-bulk-floating"><button class="Button power-node-bulk-fab" aria-disabled="true"></button></div>
    <button class="power-catalog-disconnect-button" disabled></button>
    <button class="MuiFab-root"></button>`;
  document.body.append(host);
  try {
    const buttons = [...host.querySelectorAll("button")];
    for (const button of buttons.slice(0, -1)) {
      const style = getComputedStyle(button);
      expect([style.width, style.height, style.borderRadius]).toEqual(["38px", "38px", "6px"]);
      const enabled = button === buttons[0];
      expect(style.cursor).toBe(enabled ? "pointer" : "default");
      if (!enabled) expect(style.opacity).toBe("0.45");
    }
    expect(getComputedStyle(buttons.at(-1)!).width).not.toBe("38px");
  } finally {
    host.remove();
    stop();
  }
});

it("shares floating geometry with Settings close and highlights keyboard focus on catalog actions", () => {
  const stop = startPowerButtonStyles(false);
  const host = document.createElement("div");
  host.innerHTML = `
    <div class="SettingLayout">
      <div role="button" class="close-button-module__closeButton--abc"><i class="Icon"></i></div>
    </div>
    <div class="CatalogAddButton"><button class="MuiFab-root Mui-focusVisible"><span class="MuiTouchRipple-root"></span></button></div>`;
  document.body.append(host);
  try {
    const close = host.querySelector('[role="button"]')!;
    expect(getComputedStyle(close).width).toBe("38px");
    expect(getComputedStyle(close.querySelector(".Icon")!).width).toBe("18px");
    expect(getComputedStyle(host.querySelector("button")!).outlineOffset).toBe("2px");
    expect(getComputedStyle(host.querySelector(".MuiTouchRipple-root")!).display).toBe("none");
    stop();
    expect(getComputedStyle(close).width).not.toBe("38px");
  } finally {
    host.remove();
    stop();
  }
});
