// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";

const roots = vi.hoisted(() => ({ render: vi.fn(), unmount: vi.fn(), count: 2, shortcuts: true, itemShortcuts: true }));
vi.mock("./react-roots", () => ({ renderIntoContainer: roots.render, unmountContainer: roots.unmount }));
vi.mock("../common/store/power-preferences-store", () => ({
  PowerPreferencesStore: {
    getInstanceOrCreate: () => ({
      get hotbarItemShortcuts() {
        return roots.itemShortcuts;
      },
      get hotbarShortcuts() {
        return roots.shortcuts;
      },
    }),
  },
}));
vi.mock("./ipc", () => ({ ipcRenderer: { invoke: () => Promise.resolve(roots.count) } }));
vi.mock("./native-tooltip", () => ({ NativeTooltip: () => null }));

import { startHotbarName } from "./hotbar-name";

afterEach(() => {
  document.body.innerHTML = "";
  vi.clearAllMocks();
  roots.count = 2;
  roots.shortcuts = true;
  roots.itemShortcuts = true;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("labels the active hotbar and updates after switching or renaming without changing native controls", async () => {
  document.body.innerHTML =
    '<div class="HotbarMenu"><div class="hotbar-selector-module__HotbarSelector--sample"><span data-testid="hotbar-menu-badge-for-Example">1</span></div></div>';
  const before = document.body.innerHTML;
  const stop = startHotbarName();
  await Promise.resolve();
  const host = document.querySelector("[data-power-hotbar-name]");
  expect(host?.nextElementSibling?.className).toContain("HotbarSelector");
  expect(roots.render.mock.calls.at(-1)?.[0].props.title).toBe("Example");
  const badge = document.querySelector<HTMLElement>("[data-testid]")!;
  badge.dataset.testid = "hotbar-menu-badge-for-Second panel";
  await Promise.resolve();
  expect(roots.render.mock.calls.at(-1)?.[0].props.title).toBe("Second panel");
  expect(document.querySelectorAll("[data-power-hotbar-name]")).toHaveLength(1);
  badge.dataset.testid = "hotbar-menu-badge-for-Example";
  await Promise.resolve();
  stop();
  expect(roots.unmount).toHaveBeenCalledExactlyOnceWith(host);
  expect(document.body.innerHTML).toBe(before);
});

it("hides the badge for a single hotbar and updates when hotbars are added or removed", async () => {
  vi.useFakeTimers();
  roots.count = 1;
  document.body.innerHTML =
    '<div class="HotbarMenu"><div class="hotbar-selector-module__HotbarSelector--sample"><span data-testid="hotbar-menu-badge-for-Example">1</span></div></div>';
  const stop = startHotbarName();
  await Promise.resolve();
  expect(document.querySelector("[data-power-hotbar-name]")).toBeNull();
  roots.count = 2;
  await vi.advanceTimersByTimeAsync(2000);
  expect(document.querySelector("[data-power-hotbar-name]")).not.toBeNull();
  roots.count = 1;
  await vi.advanceTimersByTimeAsync(2000);
  expect(document.querySelector("[data-power-hotbar-name]")).toBeNull();
  stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("switches hotbars with Cmd digits through native arrows while preserving input and modal shortcuts", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  document.body.innerHTML =
    '<div class="HotbarMenu"><div class="hotbar-selector-module__HotbarSelector--sample"><button class="Icon"></button><span data-testid="hotbar-menu-badge-for-Example">1</span><button class="Icon"></button></div></div><input><div class="monaco-editor" tabindex="0"></div>';
  const arrows = document.querySelectorAll<HTMLButtonElement>(".Icon");
  const next = vi.fn();
  arrows[1].addEventListener("click", next);
  const stop = startHotbarName();
  await Promise.resolve();
  const key = (target: Element | Document, code = "Digit2", extra = {}) => {
    const event = new KeyboardEvent("keydown", { code, metaKey: true, bubbles: true, cancelable: true, ...extra });
    target.dispatchEvent(event);
    return event;
  };
  expect(key(document).defaultPrevented).toBe(true);
  expect(next).toHaveBeenCalledTimes(1);
  expect(key(document, "Digit9").defaultPrevented).toBe(false);
  expect(key(document, "Digit2", { altKey: true }).defaultPrevented).toBe(false);
  expect(key(document.querySelector("input")!).defaultPrevented).toBe(false);
  expect(key(document.querySelector(".monaco-editor")!).defaultPrevented).toBe(false);
  const modal = document.createElement("div");
  modal.className = "Dialog modal";
  document.body.append(modal);
  expect(key(document).defaultPrevented).toBe(false);
  modal.remove();
  roots.shortcuts = false;
  expect(key(document).defaultPrevented).toBe(false);
  stop();
  expect(key(document).defaultPrevented).toBe(false);
  expect(next).toHaveBeenCalledTimes(1);
});

it.each([
  ["MacIntel", { metaKey: true }],
  ["Win32", { ctrlKey: true }],
])("preserves typing in Catalog search on %s", async (platform, modifier) => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  document.body.innerHTML =
    '<div class="HotbarMenu"><div class="HotbarSelector"><button class="Icon"></button><span data-testid="hotbar-menu-badge-for-Example">1</span><button class="Icon"></button></div></div><main data-testid="catalog-list-for-General"><div class="header"><div class="SearchInput"><input value="example"></div></div><div class="SearchInput"><input id="row-input"></div></main><section><div class="header"><div class="SearchInput"><input id="other-search"></div></div></section>';
  const next = vi.fn();
  document.querySelectorAll(".Icon")[1].addEventListener("click", next);
  const stop = startHotbarName();
  await Promise.resolve();
  const input = document.querySelector<HTMLInputElement>("main > .header input")!;
  input.focus();
  const key = (target: Element) => {
    const event = new KeyboardEvent("keydown", { code: "Digit2", bubbles: true, cancelable: true, ...modifier });
    target.dispatchEvent(event);
    return event;
  };
  expect(key(input).defaultPrevented).toBe(false);
  expect(next).not.toHaveBeenCalled();
  expect(input.value).toBe("example");
  expect(key(document.getElementById("row-input")!).defaultPrevented).toBe(false);
  expect(key(document.getElementById("other-search")!).defaultPrevented).toBe(false);
  const modal = document.createElement("div");
  modal.className = "Dialog modal";
  document.body.append(modal);
  expect(key(input).defaultPrevented).toBe(false);
  modal.remove();
  roots.shortcuts = false;
  expect(key(input).defaultPrevented).toBe(false);
  expect(next).not.toHaveBeenCalled();
  stop();
});

it("opens items with unmodified digits, preserves typing and obeys menu and preference guards", async () => {
  document.body.innerHTML =
    '<div class="HotbarMenu"><div id="hotbarIcon-first" tabindex="0"></div><div id="hotbarIcon-second" tabindex="0"></div><div id="hotbarIcon-third" class="avatar-module__disabled--sample"></div></div><main data-testid="catalog-list-for-Clusters"><div class="header"><div class="SearchInput"><input></div></div></main><input id="other-input"><textarea></textarea><div class="xterm" tabindex="0"></div><div contenteditable="true"></div>';
  const first = vi.fn();
  const second = vi.fn();
  document.getElementById("hotbarIcon-first")!.addEventListener("click", first);
  document.getElementById("hotbarIcon-second")!.addEventListener("click", second);
  const stop = startHotbarName();
  await Promise.resolve();
  const key = (target: Element | Document = document, code = "Digit2", extra = {}) => {
    const event = new KeyboardEvent("keydown", { code, bubbles: true, cancelable: true, ...extra });
    target.dispatchEvent(event);
    return event;
  };
  expect(key(document, "Digit1").defaultPrevented).toBe(true);
  expect(first).toHaveBeenCalledOnce();
  expect(key().defaultPrevented).toBe(true);
  expect(second).toHaveBeenCalledOnce();
  for (const element of document.querySelectorAll("#other-input, textarea, .xterm, [contenteditable]"))
    expect(key(element).defaultPrevented).toBe(false);
  expect(key(document.querySelector("main input")!).defaultPrevented).toBe(false);
  expect(key(document, "Digit3").defaultPrevented).toBe(false);
  expect(key(document, "Digit9").defaultPrevented).toBe(false);
  expect(key(document, "Digit2", { shiftKey: true }).defaultPrevented).toBe(false);
  expect(key(document, "Digit2", { repeat: true }).defaultPrevented).toBe(false);
  const menu = document.createElement("ul");
  menu.className = "Menu portal";
  document.body.append(menu);
  expect(key().defaultPrevented).toBe(false);
  menu.remove();
  roots.itemShortcuts = false;
  expect(key().defaultPrevented).toBe(false);
  stop();
  expect(key().defaultPrevented).toBe(false);
  expect(second).toHaveBeenCalledOnce();
});

it("numbers occupied items in DOM order and removes badges when item shortcuts are disabled", async () => {
  document.body.innerHTML =
    '<div class="HotbarMenu"><div class="HotbarCell"></div><div id="hotbarIcon-first"></div><div class="HotbarCell"></div><div id="hotbarIcon-second"></div></div>';
  const before = document.body.innerHTML;
  const stop = startHotbarName();
  await Promise.resolve();
  const badges = () => Array.from(document.querySelectorAll("[data-power-hotbar-number]"), (node) => node.textContent);
  expect(badges()).toEqual(["1", "2"]);
  const menu = document.querySelector(".HotbarMenu")!;
  menu.prepend(document.getElementById("hotbarIcon-second")!);
  await Promise.resolve();
  expect(document.querySelector("#hotbarIcon-second [data-power-hotbar-number]")?.textContent).toBe("1");
  roots.itemShortcuts = false;
  menu.append(document.createElement("i"));
  await Promise.resolve();
  expect(badges()).toEqual([]);
  stop();
  document.body.innerHTML = before;
});

it("restarts numbering at one when the current hotbar is replaced", async () => {
  document.body.innerHTML =
    '<div class="HotbarMenu"><div class="HotbarItems"><div id="hotbarIcon-first"></div><div id="hotbarIcon-second"></div></div></div>';
  const stop = startHotbarName();
  await Promise.resolve();
  const items = document.querySelector(".HotbarItems")!;
  items.innerHTML =
    '<div id="hotbarIcon-third" data-power-cluster-icon></div><div id="hotbarIcon-fourth" data-power-cluster-icon></div>';
  await Promise.resolve();
  expect(Array.from(items.querySelectorAll("[data-power-hotbar-number]"), (node) => node.textContent)).toEqual([
    "1",
    "2",
  ]);
  expect(items.querySelector("#hotbarIcon-third [data-power-hotbar-number]")?.textContent).toBe("1");
  stop();
});

it("aligns number badge centers with the native category marker outside the clipped avatar", async () => {
  document.body.innerHTML =
    '<div class="HotbarMenu"><div class="hotbar-icon-module__HotbarIcon--sample"><div id="hotbarIcon-sample" style="overflow:hidden"></div><i class="Icon hotbar-entity-icon-module__badge--sample"></i></div></div>';
  const wrapper = document.querySelector<HTMLElement>('[class*="HotbarIcon"]')!;
  const marker = wrapper.querySelector<HTMLElement>(".Icon")!;
  vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue({ left: 10, top: 20, width: 40, height: 40 } as DOMRect);
  vi.spyOn(marker, "getBoundingClientRect").mockReturnValue({ left: 45, top: 55, width: 15, height: 15 } as DOMRect);
  const before = document.body.innerHTML;
  const stop = startHotbarName();
  await Promise.resolve();
  const badge = wrapper.querySelector<HTMLElement>("[data-power-hotbar-number]")!;
  expect(badge.parentElement).toBe(wrapper);
  expect(badge.style.left).toBe("42.5px");
  expect(badge.textContent).toBe("1");
  expect(getComputedStyle(badge).width).toBe("14px");
  expect(getComputedStyle(badge).height).toBe("14px");
  expect(getComputedStyle(badge).top).toBe("2px");
  expect(getComputedStyle(badge).alignItems).toBe("center");
  expect(getComputedStyle(badge).justifyContent).toBe("center");
  stop();
  expect(document.body.innerHTML).toBe(before);
});

it.each([
  true,
  false,
])("releases only the initial Catalog search focus when shortcuts are enabled: %s", async (enabled) => {
  roots.shortcuts = enabled;
  roots.itemShortcuts = enabled;
  document.body.innerHTML =
    '<main data-testid="catalog-list-for-Clusters"><div class="header"><div class="SearchInput"><input autofocus></div></div></main>';
  const input = document.querySelector<HTMLInputElement>("input")!;
  input.focus();
  const stop = startHotbarName();
  await Promise.resolve();
  expect(document.activeElement === input).toBe(!enabled);
  input.focus();
  document.body.append(document.createElement("i"));
  await Promise.resolve();
  expect(document.activeElement).toBe(input);
  stop();
});

it("opens the last item with zero and badges it beyond nine while preserving modified zero", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  document.body.innerHTML = `<div class="HotbarMenu">${Array.from({ length: 12 }, (_, index) => `<div id="hotbarIcon-${index + 1}"></div>`).join("")}</div><input>`;
  const last = document.getElementById("hotbarIcon-12")!;
  const click = vi.fn();
  last.addEventListener("click", click);
  const stop = startHotbarName();
  await Promise.resolve();
  expect(Array.from(document.querySelectorAll("[data-power-hotbar-number]"), (node) => node.textContent)).toEqual([
    "1",
    "2",
    "3",
    "4",
    "5",
    "6",
    "7",
    "8",
    "9",
    "0",
  ]);
  expect(last.querySelector("[data-power-hotbar-number]")?.textContent).toBe("0");
  const key = (target: Element | Document, extra = {}) => {
    const event = new KeyboardEvent("keydown", { code: "Digit0", bubbles: true, cancelable: true, ...extra });
    target.dispatchEvent(event);
    return event;
  };
  expect(key(document).defaultPrevented).toBe(true);
  expect(click).toHaveBeenCalledOnce();
  expect(key(document.querySelector("input")!).defaultPrevented).toBe(false);
  expect(key(document, { metaKey: true }).defaultPrevented).toBe(false);
  expect(key(document, { ctrlKey: true }).defaultPrevented).toBe(false);
  stop();
});

it("skips unrelated chat mutations and remeasures markers on resize and menu replacement", async () => {
  const menu =
    '<div class="HotbarMenu"><div class="HotbarIcon"><button id="hotbarIcon-1"></button><span class="Icon badge"></span></div></div>';
  document.body.innerHTML = menu + "<main></main>";
  const marker = document.querySelector(".badge")!;
  const measure = vi.spyOn(marker, "getBoundingClientRect");
  const stop = startHotbarName();
  try {
    await Promise.resolve();
    await Promise.resolve();
    expect(measure).toHaveBeenCalled();
    measure.mockClear();
    const chat = document.querySelector("main")!;
    chat.className = "streaming";
    chat.innerHTML = "<p>Message</p>";
    await Promise.resolve();
    expect(measure).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("resize"));
    expect(measure).toHaveBeenCalled();
    document.querySelector(".HotbarMenu")!.outerHTML = menu;
    await Promise.resolve();
    expect(document.querySelector("[data-power-hotbar-number]")?.textContent).toBe("1");
  } finally {
    stop();
  }
});
