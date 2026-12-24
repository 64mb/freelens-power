// SPDX-License-Identifier: Apache-2.0
import { EventEmitter } from "node:events";
import { observable, runInAction } from "mobx";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handlers: new Map(),
  permissions: { fetch: vi.fn(), setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() },
  views: [] as any[],
  nextLoad: undefined as Promise<void> | undefined,
  nextDebugger: undefined as any,
  backgroundThrottling: true,
  floating: [] as any[],
  refreshControls: [] as any[],
  window: {
    on: vi.fn(),
    removeListener: vi.fn(),
    isDestroyed: () => false,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  },
  external: vi.fn().mockResolvedValue(undefined),
  store: {
    cards: [
      {
        id: "site",
        title: "Example",
        url: "https://example.com",
        size: "M",
        autoRefresh: false,
        refreshEvery10Seconds: false,
        selector: undefined as string | undefined,
      },
    ],
  },
}));
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class View {
    setBorderRadius = vi.fn();
    setBackgroundColor = vi.fn();
    setVisible = vi.fn();
    setBounds = vi.fn();
    addChildView = vi.fn();
    removeChildView = vi.fn();
  }
  class WebContentsView extends View {
    backgroundThrottling = mocks.backgroundThrottling;
    webContents = Object.assign(new EventEmitter(), {
      getBackgroundThrottling: vi.fn(() => this.backgroundThrottling),
      setBackgroundThrottling: vi.fn((value: boolean) => {
        this.backgroundThrottling = value;
      }),
      debugger: mocks.nextDebugger,
      mainFrame: {} as any,
      isDestroyed: () => false,
      isLoading: vi.fn(() => false),
      getURL: vi.fn(() => "https://example.com/current"),
      close: vi.fn(),
      loadURL: vi.fn(() => mocks.nextLoad ?? Promise.resolve()),
      executeJavaScriptInIsolatedWorld: vi.fn().mockResolvedValue(undefined),
      executeJavaScript: vi.fn().mockResolvedValue(undefined),
      insertCSS: vi.fn().mockResolvedValue("styles"),
      removeInsertedCSS: vi.fn().mockResolvedValue(undefined),
      setWindowOpenHandler: vi.fn(),
    });
    constructor(public options: unknown) {
      super();
      this.webContents.mainFrame = {
        executeJavaScript: vi.fn((code: string) =>
          code.includes("function dashboardSelectorAdapter") || code.includes("function dashboardReadinessAdapter")
            ? this.webContents.executeJavaScriptInIsolatedWorld(1004, [{ code }])
            : this.webContents.executeJavaScript(code),
        ),
      };
      mocks.views.push(this);
    }
  }
  class BrowserWindow extends EventEmitter {
    static fromWebContents = () => mocks.window;
    webContents = new WebContentsView({}).webContents;
    contentView = new View();
    destroyed = false;
    isDestroyed = () => this.destroyed;
    getContentBounds = () => ({ x: 0, y: 0, width: 800, height: 600 });
    setMenu = vi.fn();
    setAlwaysOnTop = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    setTitle = vi.fn();
    show = vi.fn();
    focus = vi.fn();
    close = vi.fn(() => {
      this.destroyed = true;
      this.webContents.close();
      this.emit("closed");
    });
    destroy = vi.fn(() => this.close());
    constructor(public options: unknown) {
      super();
      mocks.floating.push(this);
    }
  }
  return {
    View,
    nativeTheme: { shouldUseDarkColors: true },
    app: { getPath: () => "/unused" },
    session: { fromPartition: () => mocks.permissions },
    WebContentsView,
    BrowserWindow,
    shell: { openExternal: mocks.external },
    ipcMain: {
      handle: (name: string, fn: unknown) => mocks.handlers.set(name, fn),
      removeHandler: (name: string) => mocks.handlers.delete(name),
    },
  };
});
vi.mock("./dashboard-floating-refresh", () => ({
  createDashboardFloatingRefresh: (_window: unknown, enabled: boolean, toggle: () => void, theme?: string) => {
    const control = { enabled, toggle, theme, setTheme: vi.fn(), update: vi.fn(), dispose: vi.fn() };
    mocks.refreshControls.push(control);
    return control;
  },
}));
vi.mock("./dashboard-icon-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./dashboard-icon-cache")>()),
  loadDashboardIcons: vi.fn().mockResolvedValue([]),
  saveDashboardIcons: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../common/store/dashboard-preferences-store", () => ({
  DashboardPreferencesStore: { getInstanceOrCreate: () => mocks.store },
}));

import { loadDashboardIcons } from "./dashboard-icon-cache";
import { startDashboardViews } from "./dashboard-views";

const sync = "freelens-power:dashboard-views:sync";
const url = "https://renderer.freelens.app/extension/freelens-power/dashboard";
function event() {
  const mainFrame = { url };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame,
    getURL: (): string => url,
    getZoomFactor: () => 1,
    isDestroyed: () => false,
    send: vi.fn(),
  });
  return { sender, senderFrame: mainFrame };
}
const payload = {
  cards: [
    {
      id: "site",
      url: "https://attacker.example",
      bounds: { x: 10, y: 20, width: 300, height: 200 },
      clip: { x: 10, y: 30, width: 300, height: 190 },
    },
  ],
};
beforeEach(() => {
  mocks.store = observable(mocks.store);
  runInAction(() => {
    if (!mocks.store.cards.length)
      mocks.store.cards = [
        {
          id: "site",
          title: "Example",
          url: "https://example.com",
          size: "M",
          autoRefresh: false,
          refreshEvery10Seconds: false,
          selector: undefined,
        },
      ];
    mocks.store.cards[0].autoRefresh = false;
    mocks.store.cards[0].size = "m";
    mocks.store.cards[0].refreshEvery10Seconds = false;
    mocks.store.cards[0].selector = undefined;
  });
  mocks.views.length = 0;
  mocks.nextLoad = undefined;
  mocks.nextDebugger = undefined;
  mocks.backgroundThrottling = true;
  mocks.floating.length = 0;
  mocks.refreshControls.length = 0;
  vi.clearAllMocks();
  mocks.permissions.fetch.mockImplementation(
    async () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }),
  );
});
it("uses the Freelens theme for new and existing dashboard surfaces", async () => {
  const dispose = startDashboardViews();
  const owner = event();
  const setTheme = mocks.handlers.get("freelens-power:dashboard-views:theme");
  try {
    setTheme(owner, "light");
    await mocks.handlers.get(sync)(owner, payload);
    const container = mocks.window.contentView.addChildView.mock.calls[0][0];
    const skeleton = container.addChildView.mock.calls[1][0];
    expect(skeleton.setBackgroundColor).toHaveBeenLastCalledWith("#ffffff");
    expect(mocks.views[0].options.webPreferences.additionalArguments).toEqual([
      "--freelens-power-dashboard-theme=light",
    ]);
    await mocks.handlers.get("freelens-power:dashboard-views:pin")(owner, { id: "site", pinned: true });
    const floating = mocks.floating[0].contentView.addChildView.mock.calls[0][0];
    const refresh = mocks.refreshControls[0];
    expect(refresh.theme).toBe("light");
    expect(floating.setBackgroundColor).toHaveBeenLastCalledWith("#ffffff");
    setTheme({ ...owner, senderFrame: { url: "https://example.com" } }, "dark");
    expect(refresh.setTheme).not.toHaveBeenCalled();
    setTheme(owner, "dark");
    expect(refresh.setTheme).toHaveBeenLastCalledWith("dark");
    expect(skeleton.setBackgroundColor).toHaveBeenLastCalledWith("#202124");
    expect(floating.setBackgroundColor).toHaveBeenLastCalledWith("#202124");
    expect(mocks.views[0].webContents.executeJavaScript).toHaveBeenCalledWith(
      'document.dispatchEvent(new Event("freelens-power:dashboard:theme-dark"))',
    );
  } finally {
    dispose();
  }
});

it("masks actual loading, preserves loaded caches and ends skeleton state on failure without revealing hidden cards", async () => {
  let finish!: () => void;
  mocks.nextLoad = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const dispose = startDashboardViews();
  const owner = event();
  const handler = mocks.handlers.get(sync);
  const loading = handler(owner, payload);
  const contents = mocks.views[0].webContents;
  const container = mocks.window.contentView.addChildView.mock.calls[0][0];
  expect(contents.getBackgroundThrottling()).toBe(false);
  const skeleton = container.addChildView.mock.calls[1][0];
  expect(container.addChildView.mock.calls[0][0]).toBe(mocks.views[0]);
  expect(skeleton.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 300, height: 190 });
  expect(container.setVisible).toHaveBeenLastCalledWith(true);
  expect(container.addChildView.mock.calls[1][0].setVisible).toHaveBeenLastCalledWith(true);
  expect(owner.sender.send).toHaveBeenCalledWith("freelens-power:dashboard-views:loading", {
    id: "site",
    url: "https://example.com/",
    loading: true,
    failed: false,
  });
  await handler(owner, { cards: [], hidden: true });
  finish();
  await loading;
  expect(skeleton.setVisible).toHaveBeenLastCalledWith(false);
  expect(contents.getBackgroundThrottling()).toBe(true);
  expect(container.setVisible).toHaveBeenLastCalledWith(false);
  expect(owner.sender.send).toHaveBeenLastCalledWith("freelens-power:dashboard-views:loading", {
    id: "site",
    url: "https://example.com/",
    loading: false,
    failed: false,
  });
  owner.sender.send.mockClear();
  await handler(owner, payload);
  expect(container.setVisible).toHaveBeenLastCalledWith(true);
  expect(contents.loadURL).toHaveBeenCalledOnce();
  expect(owner.sender.send).not.toHaveBeenCalledWith(
    "freelens-power:dashboard-views:loading",
    expect.objectContaining({ loading: true }),
  );
  let fail!: (error: Error) => void;
  contents.loadURL.mockImplementationOnce(
    () =>
      new Promise<void>((_resolve, reject) => {
        fail = reject;
      }),
  );
  const refresh = mocks.handlers.get("freelens-power:dashboard-views:reload")(owner, { id: "site" });
  expect(container.setVisible).toHaveBeenLastCalledWith(true);
  expect(container.addChildView.mock.calls[1][0].setVisible).toHaveBeenLastCalledWith(true);
  expect(owner.sender.send).toHaveBeenLastCalledWith(
    "freelens-power:dashboard-views:loading",
    expect.objectContaining({ loading: true }),
  );
  await vi.waitFor(() => expect(fail).toBeTypeOf("function"));
  fail(new Error("unreachable"));
  expect(await refresh).toEqual({ failed: ["site"] });
  expect(contents.getBackgroundThrottling()).toBe(true);
  expect(owner.sender.send).toHaveBeenLastCalledWith(
    "freelens-power:dashboard-views:loading",
    expect.objectContaining({ loading: false, failed: true }),
  );
  expect(container.setVisible).toHaveBeenLastCalledWith(false);
  dispose();
});
it("does not wait for pending network requests before releasing basic page drawing", async () => {
  vi.useFakeTimers();
  let attached = false;
  const protocol = Object.assign(new EventEmitter(), {
    isAttached: () => attached,
    attach: () => {
      attached = true;
    },
    detach: vi.fn(() => {
      attached = false;
    }),
    sendCommand: vi.fn(() => new Promise(() => {})),
  });
  mocks.nextDebugger = protocol;
  const dispose = startDashboardViews();
  try {
    const owner = event();
    const loading = mocks.handlers.get(sync)(owner, payload);
    protocol.emit("message", {}, "Network.requestWillBeSent", { requestId: "data", type: "Fetch" });
    await vi.advanceTimersByTimeAsync(0);
    await loading;
    expect(protocol.detach).toHaveBeenCalledOnce();
    expect(mocks.views[0].webContents.executeJavaScript).toHaveBeenCalledWith(
      'document.dispatchEvent(new Event("freelens-power:dashboard:prepared"))',
    );
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

it("keeps skeleton state until selector application and actual page readiness finish", async () => {
  let finishLoad!: () => void;
  mocks.nextLoad = new Promise<void>((resolve) => {
    finishLoad = resolve;
  });
  const dispose = startDashboardViews();
  const owner = event();
  const loading = mocks.handlers.get(sync)(owner, payload);
  const contents = mocks.views[0].webContents;
  const container = mocks.window.contentView.addChildView.mock.calls[0][0];
  let finishSelector!: () => void;
  let finishReady!: () => void;
  contents.executeJavaScriptInIsolatedWorld
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSelector = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishReady = resolve;
        }),
    );
  finishLoad();
  await vi.waitFor(() => expect(finishSelector).toBeTypeOf("function"));
  expect(container.setVisible).toHaveBeenLastCalledWith(true);
  expect(container.addChildView.mock.calls[1][0].setVisible).toHaveBeenLastCalledWith(true);
  expect(owner.sender.send).not.toHaveBeenCalledWith(
    "freelens-power:dashboard-views:loading",
    expect.objectContaining({ loading: false }),
  );
  expect(contents.executeJavaScript).not.toHaveBeenCalled();
  finishSelector();
  await vi.waitFor(() => expect(finishReady).toBeTypeOf("function"));
  expect(container.setVisible).toHaveBeenLastCalledWith(true);
  expect(container.addChildView.mock.calls[1][0].setVisible).toHaveBeenLastCalledWith(true);
  expect(contents.executeJavaScript).not.toHaveBeenCalled();
  finishReady();
  await loading;
  expect(contents.executeJavaScript).toHaveBeenCalledWith(
    'document.dispatchEvent(new Event("freelens-power:dashboard:prepared"))',
  );
  expect(contents.setBackgroundThrottling.mock.calls.map(([value]: [boolean]) => value)).toEqual([false, true]);
  expect(container.setVisible).toHaveBeenLastCalledWith(true);
  expect(owner.sender.send).toHaveBeenLastCalledWith(
    "freelens-power:dashboard-views:loading",
    expect.objectContaining({ loading: false, failed: false }),
  );
  const calls = contents.executeJavaScriptInIsolatedWorld.mock.calls.length;
  await mocks.handlers.get(sync)(owner, payload);
  expect(contents.executeJavaScriptInIsolatedWorld).toHaveBeenCalledTimes(calls);
  dispose();
});

it("ignores an old readiness completion after a newer reload fails", async () => {
  let finishLoad!: () => void;
  mocks.nextLoad = new Promise<void>((resolve) => {
    finishLoad = resolve;
  });
  const dispose = startDashboardViews();
  const owner = event();
  const loading = mocks.handlers.get(sync)(owner, payload);
  const contents = mocks.views[0].webContents;
  let finishReady!: () => void;
  contents.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce(undefined).mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishReady = resolve;
      }),
  );
  finishLoad();
  await vi.waitFor(() => expect(finishReady).toBeTypeOf("function"));
  contents.loadURL.mockRejectedValueOnce(new Error("unreachable"));
  expect(await mocks.handlers.get("freelens-power:dashboard-views:reload")(owner, { id: "site" })).toEqual({
    failed: ["site"],
  });
  owner.sender.send.mockClear();
  finishReady();
  await loading;
  expect(contents.setBackgroundThrottling.mock.calls.map(([value]: [boolean]) => value)).toEqual([
    false,
    true,
    false,
    true,
  ]);
  expect(owner.sender.send).not.toHaveBeenCalledWith(
    "freelens-power:dashboard-views:loading",
    expect.objectContaining({ failed: false }),
  );
  expect(await mocks.handlers.get(sync)(owner, payload)).toEqual({ failed: ["site"], pinned: [] });
  dispose();
});

it("restores temporary throttling on removal and preserves an originally unthrottled view", async () => {
  let finishLoad!: () => void;
  mocks.nextLoad = new Promise<void>((resolve) => {
    finishLoad = resolve;
  });
  const dispose = startDashboardViews();
  const owner = event();
  const loading = mocks.handlers.get(sync)(owner, payload);
  const contents = mocks.views[0].webContents;
  expect(contents.getBackgroundThrottling()).toBe(false);
  owner.sender.emit("destroyed");
  expect(contents.getBackgroundThrottling()).toBe(true);
  finishLoad();
  await loading;
  expect(contents.setBackgroundThrottling.mock.calls.map(([value]: [boolean]) => value)).toEqual([false, true]);
  dispose();

  mocks.backgroundThrottling = false;
  mocks.nextLoad = undefined;
  const stop = startDashboardViews();
  const secondOwner = event();
  try {
    await mocks.handlers.get(sync)(secondOwner, payload);
    const unthrottled = mocks.views.at(-1).webContents;
    expect(unthrottled.getBackgroundThrottling()).toBe(false);
    expect(unthrottled.setBackgroundThrottling).not.toHaveBeenCalled();
    await mocks.handlers.get("freelens-power:dashboard-views:reload")(secondOwner, { id: "site" });
    expect(unthrottled.setBackgroundThrottling).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it("accepts only the dashboard top frame and configured card URLs", () => {
  const dispose = startDashboardViews();
  const owner = event();
  const handler = mocks.handlers.get(sync);
  handler({ ...owner, senderFrame: { url } }, payload);
  handler({ ...owner, senderFrame: { url: "https://example.com" } }, payload);
  expect(mocks.views).toHaveLength(0);
  handler(owner, payload);
  expect(mocks.views).toHaveLength(1);
  const view = mocks.views[0];
  expect(view.options.webPreferences).toEqual({
    additionalArguments: [],
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    partition: "persist:freelens-power-websites",
    preload: expect.stringMatching(/dashboard-preload\.cjs$/),
  });
  expect(view.webContents.loadURL).toHaveBeenCalledWith("https://example.com/");
  expect(view.setBounds).toHaveBeenCalledWith({ x: 0, y: -10, width: 300, height: 200 });
  expect(view.setBorderRadius).toHaveBeenCalledWith(12);
  view.webContents.emit("did-finish-load");
  expect(view.webContents.insertCSS).toHaveBeenCalledWith(expect.stringContaining("::-webkit-scrollbar"), {
    cssOrigin: "user",
  });
  const open = view.webContents.setWindowOpenHandler.mock.calls[0][0];
  expect(open({ url: "javascript:alert(1)" })).toEqual({ action: "deny" });
  expect(mocks.external).not.toHaveBeenCalled();
  open({ url: "https://example.org" });
  expect(mocks.external).toHaveBeenCalledWith("https://example.org");
  const preventDefault = vi.fn();
  view.webContents.emit("will-navigate", { preventDefault }, "file:///tmp/example");
  expect(preventDefault).toHaveBeenCalled();
  owner.sender.emit("did-navigate-in-page", {}, "https://renderer.freelens.app/other");
  expect(view.webContents.close).not.toHaveBeenCalled();
  expect(view.setVisible).not.toHaveBeenCalled();
  expect(owner.sender.listenerCount("destroyed")).toBe(1);
  owner.sender.emit("destroyed");
  expect(view.webContents.close).toHaveBeenCalledOnce();
  expect(owner.sender.listenerCount("destroyed")).toBe(0);
  dispose();
  expect(mocks.handlers.size).toBe(0);
});
it("rejects invalid geometry and closes removed views and all views on disposal", () => {
  const dispose = startDashboardViews();
  const owner = event();
  const handler = mocks.handlers.get(sync);
  handler(owner, { cards: [{ ...payload.cards[0], bounds: { ...payload.cards[0].bounds, width: Infinity } }] });
  expect(mocks.views).toHaveLength(0);
  handler(owner, payload);
  handler(owner, { cards: [], hidden: true });
  expect(mocks.views[0].webContents.close).not.toHaveBeenCalled();
  handler(owner, payload);
  expect(mocks.views).toHaveLength(1);
  expect(mocks.views[0].webContents.loadURL).toHaveBeenCalledOnce();
  handler(owner, { cards: [] });
  expect(mocks.views[0].webContents.close).not.toHaveBeenCalled();
  dispose();
  expect(mocks.views[0].webContents.close).toHaveBeenCalledOnce();
});

it("denies embedded website permissions", () => {
  const dispose = startDashboardViews();
  const callback = vi.fn();
  mocks.permissions.setPermissionRequestHandler.mock.calls[0][0]({}, "media", callback);
  expect(callback).toHaveBeenCalledWith(false);
  expect(mocks.permissions.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false);
  dispose();
});

it("scales native coordinates for page zoom and reports failed loads", async () => {
  const dispose = startDashboardViews();
  const owner = event();
  owner.sender.getZoomFactor = vi.fn(() => 1.5) as () => 1;
  await mocks.handlers.get(sync)(owner, payload);
  expect(mocks.views[0].setBounds).toHaveBeenCalledWith({ x: 0, y: -15, width: 450, height: 300 });
  mocks.views[0].webContents.loadURL.mockRejectedValueOnce(new Error("unreachable"));
  expect(await mocks.handlers.get("freelens-power:dashboard-views:reload")(owner, { id: "site" })).toEqual({
    failed: ["site"],
  });
  expect(await mocks.handlers.get(sync)(owner, payload)).toEqual({ failed: ["site"], pinned: [] });
  dispose();
});

it("uses safe website-reported icons and repeats them when an existing view is synchronized", async () => {
  const dispose = startDashboardViews();
  const owner = event();
  const handler = mocks.handlers.get(sync);
  await handler(owner, payload);
  const contents = mocks.views[0].webContents;
  owner.sender.send.mockClear();
  contents.emit("page-favicon-updated", {}, ["javascript:alert(1)", "https://user:password@example.com/icon.png"]);
  expect(owner.sender.send).not.toHaveBeenCalled();
  contents.emit("page-favicon-updated", {}, ["javascript:alert(1)", "https://example.com/assets/icon.png"]);
  expect(owner.sender.send).toHaveBeenLastCalledWith("freelens-power:dashboard-site-icons");
  await vi.waitFor(() => expect(owner.sender.send).toHaveBeenLastCalledWith("freelens-power:dashboard-site-icons"));
  owner.sender.send.mockClear();
  await handler(owner, payload);
  const iconInvalidations = owner.sender.send.mock.calls.filter(
    ([channel]) => channel === "freelens-power:dashboard-site-icons",
  );
  expect(iconInvalidations.length).toBeGreaterThan(0);
  expect(iconInvalidations.every((args) => args.length === 1)).toBe(true);
  dispose();
  owner.sender.send.mockClear();
  contents.emit("page-favicon-updated", {}, ["https://example.com/other.png"]);
  expect(owner.sender.send).not.toHaveBeenCalled();
});

it("loads icons through the website session and cancels late updates on disposal", async () => {
  const dispose = startDashboardViews();
  const owner = event();
  await mocks.handlers.get(sync)(owner, payload);
  const contents = mocks.views[0].webContents;
  contents.emit("page-favicon-updated", {}, ["https://example.com/icon.png"]);
  await vi.waitFor(() => expect(owner.sender.send).toHaveBeenLastCalledWith("freelens-power:dashboard-site-icons"));
  expect(mocks.permissions.fetch).toHaveBeenCalledWith(
    "https://example.com/icon.png",
    expect.objectContaining({ credentials: "include", redirect: "manual" }),
  );
  let finish: (value: Response) => void = () => {};
  mocks.permissions.fetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  contents.emit("page-favicon-updated", {}, ["https://example.com/other.png"]);
  const signal = mocks.permissions.fetch.mock.calls.at(-1)?.[1].signal;
  dispose();
  expect(signal.aborted).toBe(true);
  owner.sender.send.mockClear();
  finish(new Response(new Uint8Array([4]), { headers: { "content-type": "image/png" } }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(owner.sender.send).not.toHaveBeenCalled();
});
it("rejects unsafe favicon redirects and non-image responses", async () => {
  const dispose = startDashboardViews();
  const owner = event();
  await mocks.handlers.get(sync)(owner, payload);
  owner.sender.send.mockClear();
  mocks.permissions.fetch.mockResolvedValueOnce(
    new Response(null, { status: 302, headers: { location: "file:///tmp/icon.png" } }),
  );
  mocks.views[0].webContents.emit("page-favicon-updated", {}, ["https://example.com/icon.png"]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(mocks.permissions.fetch).toHaveBeenCalledOnce();
  expect(owner.sender.send).toHaveBeenCalledOnce();
  mocks.permissions.fetch.mockResolvedValueOnce(new Response("text", { headers: { "content-type": "text/html" } }));
  mocks.views[0].webContents.emit("page-favicon-updated", {}, ["https://example.com/icon.png"]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(owner.sender.send).toHaveBeenCalledTimes(2);
  dispose();
});

it("keeps pages alive across route changes, hides on unmount, and reloads only explicitly", async () => {
  const dispose = startDashboardViews();
  const owner = event();
  const syncViews = mocks.handlers.get(sync);
  await syncViews(owner, payload);
  const contents = mocks.views[0].webContents;
  const container = mocks.window.contentView.addChildView.mock.calls[0][0];
  owner.sender.emit("did-navigate-in-page", {}, "https://renderer.freelens.app/other");
  expect(container.setVisible).toHaveBeenLastCalledWith(false);
  expect(contents.close).not.toHaveBeenCalled();
  await syncViews(owner, payload);
  expect(container.setVisible).toHaveBeenLastCalledWith(true);
  expect(contents.loadURL).toHaveBeenCalledOnce();
  owner.sender.mainFrame.url = "https://renderer.freelens.app/other";
  owner.sender.getURL = () => owner.sender.mainFrame.url;
  mocks.handlers.get("freelens-power:dashboard-views:clear")(owner);
  expect(container.setVisible).toHaveBeenLastCalledWith(false);
  const reload = mocks.handlers.get("freelens-power:dashboard-views:reload");
  await reload(owner, { id: "site" });
  expect(contents.loadURL).toHaveBeenCalledOnce();
  owner.sender.mainFrame.url = url;
  expect(await reload(owner, { id: "site" })).toEqual({ failed: [] });
  expect(contents.loadURL).toHaveBeenLastCalledWith("https://example.com/current");
  expect(contents.loadURL).toHaveBeenCalledTimes(2);
  dispose();
});

it("refreshes enabled cached pages every ten minutes and applies settings while hidden", async () => {
  vi.useFakeTimers();
  const dispose = startDashboardViews();
  try {
    const owner = event();
    await mocks.handlers.get(sync)(owner, payload);
    const contents = mocks.views[0].webContents;
    owner.sender.mainFrame.url = "https://renderer.freelens.app/other";
    owner.sender.getURL = () => owner.sender.mainFrame.url;
    owner.sender.emit("did-navigate-in-page", {}, owner.sender.mainFrame.url);
    await vi.advanceTimersByTimeAsync(600000);
    expect(contents.loadURL).toHaveBeenCalledOnce();
    runInAction(() => {
      mocks.store.cards[0].autoRefresh = true;
    });
    await vi.advanceTimersByTimeAsync(599999);
    expect(contents.loadURL).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(contents.loadURL).toHaveBeenCalledTimes(2);
    expect(contents.loadURL).toHaveBeenLastCalledWith("https://example.com/current");
    owner.sender.mainFrame.url = url;
    await vi.advanceTimersByTimeAsync(600000);
    expect(contents.loadURL).toHaveBeenCalledTimes(2);
    owner.sender.mainFrame.url = "https://renderer.freelens.app/other";
    contents.isLoading.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(600000);
    expect(contents.loadURL).toHaveBeenCalledTimes(3);
    contents.isLoading.mockReturnValue(false);
    runInAction(() => {
      if (!mocks.store.cards.length)
        mocks.store.cards = [
          {
            id: "site",
            title: "Example",
            url: "https://example.com",
            size: "M",
            autoRefresh: false,
            refreshEvery10Seconds: false,
            selector: undefined,
          },
        ];
      mocks.store.cards[0].autoRefresh = false;
      mocks.store.cards[0].selector = undefined;
    });
    await vi.advanceTimersByTimeAsync(600000);
    expect(contents.loadURL).toHaveBeenCalledTimes(3);
    runInAction(() => {
      mocks.store.cards[0].autoRefresh = true;
    });
    dispose();
    await vi.advanceTimersByTimeAsync(600000);
    expect(contents.loadURL).toHaveBeenCalledTimes(3);
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

it("caches an icon that finishes loading away from the dashboard and replays it on return", async () => {
  const dispose = startDashboardViews();
  const owner = event();
  await mocks.handlers.get(sync)(owner, payload);
  let finish: (value: Response) => void = () => {};
  mocks.permissions.fetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  mocks.views[0].webContents.emit("page-favicon-updated", {}, ["https://example.com/icon.png"]);
  owner.sender.mainFrame.url = "https://renderer.freelens.app/other";
  owner.sender.getURL = () => owner.sender.mainFrame.url;
  owner.sender.send.mockClear();
  finish(new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(owner.sender.send).toHaveBeenCalledExactlyOnceWith("freelens-power:dashboard-site-icons");
  owner.sender.mainFrame.url = url;
  await mocks.handlers.get(sync)(owner, payload);
  expect(owner.sender.send).toHaveBeenLastCalledWith("freelens-power:dashboard-site-icons");
  dispose();
});

it("shares only cached image data with trusted host settings without fetching requested URLs", async () => {
  const dispose = startDashboardViews();
  const owner = event();
  await mocks.handlers.get(sync)(owner, payload);
  mocks.views[0].webContents.emit("page-favicon-updated", {}, ["https://example.com/assets/brand.png"]);
  const snapshot = mocks.handlers.get("freelens-power:dashboard-site-icons");
  await vi.waitFor(async () =>
    expect(await snapshot(owner)).toEqual([
      { id: "site", pageUrl: "https://example.com/", dataUrl: "data:image/png;base64,AQID" },
    ]),
  );
  const settingsUrl = "https://renderer.freelens.app/preferences";
  owner.senderFrame.url = settingsUrl;
  owner.sender.getURL = () => settingsUrl;
  expect(await snapshot(owner)).toHaveLength(1);
  expect(await snapshot({ ...owner, senderFrame: { url: settingsUrl } })).toEqual([]);
  owner.senderFrame.url = "https://example.com";
  expect(await snapshot(owner)).toEqual([]);
  owner.senderFrame.url = settingsUrl;
  const requests = mocks.permissions.fetch.mock.calls.length;
  await snapshot(owner, { url: "https://arbitrary.example/icon" });
  expect(mocks.permissions.fetch).toHaveBeenCalledTimes(requests);
  runInAction(() => {
    mocks.store.cards[0].url = "https://example.org";
  });
  expect(await snapshot(owner)).toEqual([]);
  runInAction(() => {
    mocks.store.cards[0].url = "https://example.com";
  });
  dispose();
});

it("loads saved icons before settings snapshot and discards old card identities without opening websites", async () => {
  vi.mocked(loadDashboardIcons).mockResolvedValueOnce([
    { id: "site", pageUrl: "https://example.com/", dataUrl: "data:image/png;base64,AQID" },
    { id: "removed", pageUrl: "https://example.org/", dataUrl: "data:image/png;base64,AQID" },
    { id: "site", pageUrl: "https://old.example/", dataUrl: "data:image/png;base64,AQID" },
  ]);
  const dispose = startDashboardViews();
  const owner = event();
  const settingsUrl = "https://renderer.freelens.app/preferences";
  owner.senderFrame.url = settingsUrl;
  owner.sender.getURL = () => settingsUrl;
  expect(await mocks.handlers.get("freelens-power:dashboard-site-icons")(owner)).toEqual([
    { id: "site", pageUrl: "https://example.com/", dataUrl: "data:image/png;base64,AQID" },
  ]);
  expect(mocks.views).toHaveLength(0);
  expect(mocks.permissions.fetch).not.toHaveBeenCalled();
  dispose();
});

it("updates selectors in cached hidden views without reloading website history", async () => {
  const dispose = startDashboardViews();
  const owner = event();
  await mocks.handlers.get(sync)(owner, payload);
  const contents = mocks.views[0].webContents;
  contents.emit("did-finish-load");
  expect(contents.executeJavaScriptInIsolatedWorld).toHaveBeenCalledWith(1004, [
    { code: expect.stringContaining(')("")') },
  ]);
  await mocks.handlers.get(sync)(owner, { hidden: true });
  runInAction(() => {
    mocks.store.cards[0].selector = "main .chart";
  });
  expect(contents.executeJavaScriptInIsolatedWorld.mock.lastCall[1][0].code).toContain(')("main .chart")');
  contents.emit("did-finish-load");
  expect(contents.executeJavaScriptInIsolatedWorld.mock.lastCall[1][0].code).toContain(')("main .chart")');
  runInAction(() => {
    mocks.store.cards[0].selector = undefined;
  });
  expect(contents.executeJavaScriptInIsolatedWorld.mock.lastCall[1][0].code).toContain(')("")');
  expect(contents.loadURL).toHaveBeenCalledOnce();
  dispose();
  expect(contents.close).toHaveBeenCalledOnce();
});

it("forwards website Escape only to its trusted active dashboard owner", async () => {
  const dispose = startDashboardViews();
  const owner = event();
  await mocks.handlers.get(sync)(owner, payload);
  const website = mocks.views[0].webContents;
  owner.sender.send.mockClear();
  website.emit("before-input-event", {}, { type: "keyDown", key: "Escape" });
  expect(owner.sender.send).toHaveBeenCalledExactlyOnceWith("freelens-power:dashboard-escape");
  owner.sender.send.mockClear();
  website.emit("before-input-event", {}, { type: "keyUp", key: "Escape" });
  owner.sender.mainFrame.url = "https://renderer.freelens.app/other";
  website.emit("before-input-event", {}, { type: "keyDown", key: "Escape" });
  expect(owner.sender.send).not.toHaveBeenCalled();
  dispose();
});

it("pins one hardened duplicate, preserves the cached grid view and focuses without reopening", async () => {
  const dispose = startDashboardViews();
  const owner = event();
  const handler = mocks.handlers.get(sync);
  const pin = mocks.handlers.get("freelens-power:dashboard-views:pin");
  try {
    await handler(owner, payload);
    const original = mocks.views[0];
    expect(await pin({ ...owner, senderFrame: { url } }, { id: "site", pinned: true })).toBeUndefined();
    expect(await pin(owner, { id: "unknown", pinned: true })).toBeUndefined();
    expect(mocks.floating).toHaveLength(0);
    expect(await pin(owner, { id: "site", pinned: true, url: "https://attacker.example", width: 1 })).toEqual({
      pinned: ["site"],
    });
    const floating = mocks.floating[0];
    expect(floating.options).toMatchObject({
      title: "Example",
      width: 800,
      height: 600,
      resizable: true,
      alwaysOnTop: true,
      webPreferences: {
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        partition: "persist:freelens-power-websites",
        preload: expect.stringMatching(/dashboard-preload\.cjs$/),
      },
    });
    expect(floating.setMenu).toHaveBeenCalledWith(null);
    expect(floating.setAlwaysOnTop).toHaveBeenCalledWith(true, "floating");
    expect(floating.webContents.loadURL).toHaveBeenCalledExactlyOnceWith("https://example.com/");
    expect(original.webContents.loadURL).toHaveBeenCalledOnce();
    expect(original.webContents.close).not.toHaveBeenCalled();
    expect(mocks.window.contentView.removeChildView).not.toHaveBeenCalled();
    const originalBounds = original.setBounds.mock.calls.length;
    await handler(owner, payload);
    await handler(owner, { hidden: true, cards: [] });
    owner.sender.emit("did-navigate-in-page", {}, "https://renderer.freelens.app/other");
    expect(original.setBounds).toHaveBeenCalledTimes(originalBounds);
    expect(floating.close).not.toHaveBeenCalled();
    expect(floating.webContents.close).not.toHaveBeenCalled();
    owner.sender.getURL = () => url;
    await pin(owner, { id: "site", focus: true });
    expect(floating.focus).toHaveBeenCalledOnce();
    expect(mocks.floating).toHaveLength(1);
    floating.close();
    expect(owner.sender.send).toHaveBeenLastCalledWith("freelens-power:dashboard-views:pinned", []);
    await handler(owner, payload);
    expect(mocks.views).toHaveLength(2);
    expect(original.webContents.loadURL).toHaveBeenCalledOnce();
    expect(original.setBounds.mock.calls.length).toBeGreaterThan(originalBounds);
  } finally {
    dispose();
  }
});

it("applies live selectors to both copies and destroys floating windows on removal or disposal", async () => {
  const dispose = startDashboardViews();
  const owner = event();
  await mocks.handlers.get(sync)(owner, payload);
  await mocks.handlers.get("freelens-power:dashboard-views:pin")(owner, { id: "site", pinned: true });
  const original = mocks.views[0];
  const floating = mocks.floating[0];
  runInAction(() => {
    mocks.store.cards[0].selector = ".example";
  });
  expect(original.webContents.executeJavaScriptInIsolatedWorld).toHaveBeenCalledWith(1004, [
    { code: expect.stringContaining(".example") },
  ]);
  await vi.waitFor(() =>
    expect(floating.webContents.executeJavaScriptInIsolatedWorld).toHaveBeenCalledWith(1004, [
      { code: expect.stringContaining(".example") },
    ]),
  );
  const open = floating.webContents.setWindowOpenHandler.mock.calls[0][0];
  expect(open({ url: "file:///example" })).toEqual({ action: "deny" });
  const preventDefault = vi.fn();
  floating.webContents.emit("will-navigate", { preventDefault }, "javascript:example");
  expect(preventDefault).toHaveBeenCalled();
  runInAction(() => {
    mocks.store.cards = [];
  });
  expect(floating.close).toHaveBeenCalledOnce();
  expect(original.webContents.close).toHaveBeenCalledOnce();
  dispose();
  expect(floating.close).toHaveBeenCalledOnce();
});

it("closes pinned duplicates and cached cards when their owner is destroyed or the feature stops", async () => {
  for (const destroyOwner of [true, false]) {
    const dispose = startDashboardViews();
    const owner = event();
    await mocks.handlers.get(sync)(owner, payload);
    const original = mocks.views.at(-1);
    await mocks.handlers.get("freelens-power:dashboard-views:pin")(owner, { id: "site", pinned: true });
    const floating = mocks.floating.at(-1);
    if (destroyOwner) owner.sender.emit("destroyed");
    dispose();
    expect(floating.close).toHaveBeenCalledOnce();
    expect(floating.webContents.close).toHaveBeenCalledOnce();
    expect(original.webContents.close).toHaveBeenCalledOnce();
  }
});

it("refreshes both the cached card and pinned page manually while pausing automatic refresh", async () => {
  vi.useFakeTimers();
  const dispose = startDashboardViews();
  const owner = event();
  try {
    runInAction(() => {
      mocks.store.cards[0].autoRefresh = true;
    });
    await mocks.handlers.get(sync)(owner, payload);
    const original = mocks.views[0];
    await mocks.handlers.get("freelens-power:dashboard-views:pin")(owner, { id: "site", pinned: true });
    const floating = mocks.floating[0];
    floating.webContents.getURL.mockReturnValue("https://example.com/pinned-page");
    owner.sender.getURL = () => "https://renderer.freelens.app/other";
    await vi.advanceTimersByTimeAsync(600000);
    expect(original.webContents.loadURL).toHaveBeenCalledOnce();
    expect(floating.webContents.loadURL).toHaveBeenCalledOnce();
    owner.sender.getURL = () => url;
    const refresh = mocks.handlers.get("freelens-power:dashboard-views:reload");
    expect(await refresh(owner, { id: "site" })).toEqual({ failed: [] });
    expect(original.webContents.loadURL).toHaveBeenLastCalledWith("https://example.com/current");
    expect(floating.webContents.loadURL).toHaveBeenLastCalledWith("https://example.com/pinned-page");
    expect(floating.webContents.loadURL).toHaveBeenCalledTimes(2);
    floating.webContents.loadURL.mockRejectedValueOnce(new Error("example failure"));
    expect(await refresh(owner, { id: "site" })).toEqual({ failed: ["site"] });
    floating.close();
    expect(await mocks.handlers.get(sync)(owner, payload)).toEqual({ failed: [], pinned: [] });
    const container = mocks.window.contentView.addChildView.mock.calls[0][0];
    expect(container.setVisible).toHaveBeenLastCalledWith(true);
    expect(owner.sender.send).toHaveBeenLastCalledWith("freelens-power:dashboard-views:loading", {
      id: "site",
      url: "https://example.com/",
      loading: false,
      failed: false,
    });
    expect(original.webContents.loadURL).toHaveBeenCalledTimes(3);
    expect(await refresh(owner, { id: "site" })).toEqual({ failed: [] });
    expect(floating.webContents.loadURL).toHaveBeenCalledTimes(3);
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

it("keeps pinned skeletons through selector readiness, navigation and refresh and cancels stale completion", async () => {
  const dispose = startDashboardViews();
  const owner = event();
  try {
    await mocks.handlers.get(sync)(owner, payload);
    let finishLoad!: () => void;
    mocks.nextLoad = new Promise<void>((resolve) => {
      finishLoad = resolve;
    });
    await mocks.handlers.get("freelens-power:dashboard-views:pin")(owner, { id: "site", pinned: true });
    const floating = mocks.floating[0];
    const contents = floating.webContents;
    const skeleton = floating.contentView.addChildView.mock.calls[0][0];
    expect(skeleton.setBounds).toHaveBeenCalledWith({ x: 0, y: 0, width: 800, height: 600 });
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(true);
    let finishSelector!: () => void;
    let finishReady!: () => void;
    contents.executeJavaScriptInIsolatedWorld
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishSelector = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishReady = resolve;
          }),
      );
    finishLoad();
    await vi.waitFor(() => expect(finishSelector).toBeTypeOf("function"));
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(true);
    finishSelector();
    await vi.waitFor(() => expect(finishReady).toBeTypeOf("function"));
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(true);
    finishReady();
    await vi.waitFor(() => expect(skeleton.setVisible).toHaveBeenLastCalledWith(false));
    expect(contents.getBackgroundThrottling()).toBe(true);

    contents.emit("did-start-navigation", {}, "https://example.com/next", false, true);
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(true);
    contents.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce(undefined).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishReady = resolve;
        }),
    );
    const previousReady = finishReady;
    contents.emit("did-finish-load");
    await vi.waitFor(() => expect(finishReady).not.toBe(previousReady));
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(true);
    const staleReady = finishReady;
    contents.emit("did-start-navigation", {}, "https://example.com/newer", false, true);
    staleReady();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(true);
    contents.emit("did-finish-load");
    await vi.waitFor(() => expect(skeleton.setVisible).toHaveBeenLastCalledWith(false));

    mocks.nextLoad = undefined;
    let finishRefresh!: () => void;
    contents.loadURL.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRefresh = resolve;
        }),
    );
    const refresh = mocks.handlers.get("freelens-power:dashboard-views:reload")(owner, { id: "site" });
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(true);
    await vi.waitFor(() => expect(finishRefresh).toBeTypeOf("function"));
    finishRefresh();
    expect(await refresh).toEqual({ failed: [] });
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(false);

    contents.isLoading.mockReturnValue(true);
    runInAction(() => {
      mocks.store.cards[0].selector = ".updated";
    });
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(true);
    contents.isLoading.mockReturnValue(false);
    contents.emit("did-finish-load");
    await vi.waitFor(() => expect(skeleton.setVisible).toHaveBeenLastCalledWith(false));
    expect(contents.executeJavaScriptInIsolatedWorld).toHaveBeenCalledWith(1004, [
      { code: expect.stringContaining(')(".updated")') },
    ]);
    contents.emit("did-start-navigation", {}, "https://example.com/pending", false, true);
    expect(contents.getBackgroundThrottling()).toBe(false);
    floating.close();
    expect(contents.getBackgroundThrottling()).toBe(true);
  } finally {
    dispose();
  }
});

it("releases pinned pages after basic readiness despite pending SPA requests and handles navigation failure", async () => {
  vi.useFakeTimers();
  const dispose = startDashboardViews();
  const owner = event();
  try {
    await mocks.handlers.get(sync)(owner, payload);
    let attached = false;
    const protocol = Object.assign(new EventEmitter(), {
      isAttached: vi.fn(() => attached),
      attach: vi.fn(() => {
        attached = true;
      }),
      detach: vi.fn(() => {
        attached = false;
      }),
      sendCommand: vi.fn().mockResolvedValue({}),
    });
    mocks.nextDebugger = protocol;
    await mocks.handlers.get("freelens-power:dashboard-views:pin")(owner, { id: "site", pinned: true });
    const floating = mocks.floating[0];
    const contents = floating.webContents;
    const skeleton = floating.contentView.addChildView.mock.calls[0][0];
    protocol.emit("message", {}, "Network.requestWillBeSent", { requestId: "data", type: "Fetch" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(false);
    protocol.emit("message", {}, "Network.loadingFinished", { requestId: "data" });
    await vi.advanceTimersByTimeAsync(350);
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(false);
    expect(protocol.detach).toHaveBeenCalledOnce();
    expect(contents.getBackgroundThrottling()).toBe(true);

    contents.emit("did-start-navigation", {}, "https://example.com/frame", false, false);
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(false);
    contents.emit("did-start-navigation", {}, "https://example.com/failed", false, true);
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(true);
    contents.emit("did-fail-load", {}, -105, "unreachable", "https://example.com/failed", true);
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(false);
    expect(protocol.detach).toHaveBeenCalledTimes(2);
    expect(contents.getBackgroundThrottling()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

it("refreshes visible widgets at ten-second boundaries and stops when the widget toggle is disabled", async () => {
  vi.useFakeTimers();
  const dispose = startDashboardViews();
  try {
    const owner = event();
    await mocks.handlers.get(sync)(owner, payload);
    const contents = mocks.views[0].webContents;
    runInAction(() => {
      mocks.store.cards[0].refreshEvery10Seconds = true;
    });
    await vi.advanceTimersByTimeAsync(9999);
    expect(contents.loadURL).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(contents.loadURL).toHaveBeenCalledTimes(2);
    expect(contents.loadURL).toHaveBeenLastCalledWith("https://example.com/current");
    runInAction(() => {
      mocks.store.cards[0].refreshEvery10Seconds = false;
    });
    await vi.advanceTimersByTimeAsync(30000);
    expect(contents.loadURL).toHaveBeenCalledTimes(2);
    runInAction(() => {
      mocks.store.cards[0].refreshEvery10Seconds = true;
    });
    await vi.advanceTimersByTimeAsync(9999);
    expect(contents.loadURL).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(contents.loadURL).toHaveBeenCalledTimes(3);
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

it("waits ten seconds after preparation completes before refreshing again", async () => {
  vi.useFakeTimers();
  const dispose = startDashboardViews();
  try {
    const owner = event();
    await mocks.handlers.get(sync)(owner, payload);
    const contents = mocks.views[0].webContents;
    let complete!: () => void;
    contents.loadURL.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    runInAction(() => {
      mocks.store.cards[0].refreshEvery10Seconds = true;
    });
    await vi.advanceTimersByTimeAsync(10000);
    expect(contents.loadURL).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(33500);
    expect(contents.loadURL).toHaveBeenCalledTimes(2);
    complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(contents.loadURL).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(9999);
    expect(contents.loadURL).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(contents.loadURL).toHaveBeenCalledTimes(3);
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

it("refreshes the actual pinned page every ten seconds away from the dashboard without overlapping its preparation", async () => {
  vi.useFakeTimers();
  const dispose = startDashboardViews();
  try {
    const owner = event();
    runInAction(() => {
      mocks.store.cards[0].refreshEvery10Seconds = true;
    });
    await mocks.handlers.get(sync)(owner, payload);
    const cached = mocks.views[0].webContents;
    await mocks.handlers.get("freelens-power:dashboard-views:pin")(owner, { id: "site", pinned: true });
    const floating = mocks.floating[0].webContents;
    floating.getURL.mockReturnValue("https://example.com/pinned-page");
    await vi.advanceTimersByTimeAsync(0);
    owner.sender.mainFrame.url = "https://renderer.freelens.app/other";
    owner.sender.getURL = () => owner.sender.mainFrame.url;
    owner.sender.emit("did-navigate-in-page", {}, owner.sender.mainFrame.url);
    let complete!: () => void;
    floating.loadURL.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    await vi.advanceTimersByTimeAsync(9999);
    expect(floating.loadURL).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(floating.loadURL).toHaveBeenCalledTimes(2);
    expect(floating.loadURL).toHaveBeenLastCalledWith("https://example.com/pinned-page");
    expect(cached.loadURL).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20000);
    expect(floating.loadURL).toHaveBeenCalledTimes(2);
    expect(cached.loadURL).toHaveBeenCalledTimes(2);
    complete();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10000);
    expect(floating.loadURL).toHaveBeenCalledTimes(3);
    runInAction(() => {
      mocks.store.cards[0].refreshEvery10Seconds = false;
    });
    await vi.advanceTimersByTimeAsync(30000);
    expect(floating.loadURL).toHaveBeenCalledTimes(3);
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

it("restores a fresh ten-minute background interval after disabling the ten-second override", async () => {
  vi.useFakeTimers();
  const dispose = startDashboardViews();
  try {
    const owner = event();
    runInAction(() => {
      mocks.store.cards[0].autoRefresh = true;
      mocks.store.cards[0].refreshEvery10Seconds = true;
    });
    await mocks.handlers.get(sync)(owner, payload);
    const contents = mocks.views[0].webContents;
    await vi.advanceTimersByTimeAsync(5000);
    runInAction(() => {
      mocks.store.cards[0].refreshEvery10Seconds = false;
    });
    owner.sender.mainFrame.url = "https://renderer.freelens.app/other";
    owner.sender.getURL = () => owner.sender.mainFrame.url;
    owner.sender.emit("did-navigate-in-page", {}, owner.sender.mainFrame.url);
    await vi.advanceTimersByTimeAsync(599999);
    expect(contents.loadURL).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(contents.loadURL).toHaveBeenCalledTimes(2);
    runInAction(() => {
      mocks.store.cards[0].refreshEvery10Seconds = true;
    });
    await vi.advanceTimersByTimeAsync(600000);
    expect(contents.loadURL).toHaveBeenCalledTimes(2);
    dispose();
    await vi.advanceTimersByTimeAsync(600000);
    expect(contents.loadURL).toHaveBeenCalledTimes(2);
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

it("uses a short fallback if DOM readiness evaluation fails despite pending requests", async () => {
  vi.useFakeTimers();
  const protocol = Object.assign(new EventEmitter(), {
    isAttached: vi.fn(() => false),
    attach: vi.fn(),
    detach: vi.fn(),
    sendCommand: vi.fn().mockResolvedValue({}),
  });
  mocks.nextDebugger = protocol;
  const dispose = startDashboardViews();
  try {
    const owner = event();
    const loading = mocks.handlers.get(sync)(owner, payload);
    const contents = mocks.views[0].webContents;
    contents.executeJavaScriptInIsolatedWorld
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("readiness unavailable"));
    protocol.emit("message", {}, "Network.requestWillBeSent", { requestId: "data", type: "Fetch" });
    await vi.advanceTimersByTimeAsync(1000);
    const container = mocks.window.contentView.addChildView.mock.calls[0][0];
    expect(container.setVisible).toHaveBeenLastCalledWith(true);
    expect(container.addChildView.mock.calls[1][0].setVisible).toHaveBeenLastCalledWith(false);
    protocol.emit("message", {}, "Network.loadingFinished", { requestId: "data" });
    await vi.advanceTimersByTimeAsync(550);
    await loading;
    expect(container.setVisible).toHaveBeenLastCalledWith(true);
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

it("starts the first automatic refresh interval after a slow initial page is ready", async () => {
  vi.useFakeTimers();
  let complete!: () => void;
  mocks.nextLoad = new Promise<void>((resolve) => {
    complete = resolve;
  });
  runInAction(() => {
    mocks.store.cards[0].refreshEvery10Seconds = true;
  });
  const dispose = startDashboardViews();
  try {
    const owner = event();
    const loading = mocks.handlers.get(sync)(owner, payload);
    const contents = mocks.views[0].webContents;
    await vi.advanceTimersByTimeAsync(9500);
    complete();
    await loading;
    await vi.advanceTimersByTimeAsync(9999);
    expect(contents.loadURL).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(contents.loadURL).toHaveBeenCalledTimes(2);
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

it("reveals prepared selected content without waiting for unrelated ongoing page requests", async () => {
  vi.useFakeTimers();
  runInAction(() => {
    mocks.store.cards[0].selector = "#chart";
  });
  const protocol = Object.assign(new EventEmitter(), {
    isAttached: vi.fn(() => false),
    attach: vi.fn(),
    detach: vi.fn(),
    sendCommand: vi.fn().mockResolvedValue({}),
  });
  mocks.nextDebugger = protocol;
  const dispose = startDashboardViews();
  try {
    const owner = event();
    const loading = mocks.handlers.get(sync)(owner, payload);
    protocol.emit("message", {}, "Network.requestWillBeSent", { requestId: "unrelated", type: "Fetch" });
    await vi.advanceTimersByTimeAsync(0);
    await loading;
    expect(protocol.attach).toHaveBeenCalledOnce();
    expect(protocol.listenerCount("message")).toBe(0);
    const contents = mocks.views[0].webContents;
    expect(contents.executeJavaScript).toHaveBeenCalledWith(
      'document.dispatchEvent(new Event("freelens-power:dashboard:prepared"))',
    );
    expect(owner.sender.send).toHaveBeenCalledWith(
      "freelens-power:dashboard-views:loading",
      expect.objectContaining({ loading: false }),
    );
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

it("shows scrollbars only for expanded cards and removes stale asynchronous style insertions", async () => {
  const dispose = startDashboardViews();
  try {
    const owner = event();
    const syncCards = mocks.handlers.get(sync);
    await syncCards(owner, payload);
    const contents = mocks.views[0].webContents;
    expect(contents.insertCSS).toHaveBeenCalledWith(expect.stringContaining("scrollbar-width"), { cssOrigin: "user" });
    await syncCards(owner, { cards: [{ ...payload.cards[0], scrollbars: true }] });
    expect(contents.removeInsertedCSS).toHaveBeenCalledWith("styles");
    expect(contents.insertCSS).toHaveBeenLastCalledWith(expect.stringContaining("scrollbar-width: auto !important"), {
      cssOrigin: "user",
    });
    contents.insertCSS.mockClear();
    contents.emit("did-finish-load");
    await Promise.resolve();
    await Promise.resolve();
    expect(contents.insertCSS).toHaveBeenLastCalledWith(expect.stringContaining("display: revert !important"), {
      cssOrigin: "user",
    });
    contents.insertCSS.mockClear();
    let inserted!: (key: string) => void;
    contents.insertCSS.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          inserted = resolve;
        }),
    );
    await syncCards(owner, payload);
    await syncCards(owner, { cards: [{ ...payload.cards[0], scrollbars: true }] });
    inserted("stale-styles");
    await Promise.resolve();
    await Promise.resolve();
    expect(contents.removeInsertedCSS).toHaveBeenCalledWith("stale-styles");
    await syncCards(owner, payload);
    expect(contents.insertCSS).toHaveBeenLastCalledWith(expect.stringContaining("scrollbar-width: none !important"), {
      cssOrigin: "user",
    });
  } finally {
    dispose();
  }
});

it("prepares and releases cached self-navigation without issuing a second loadURL", async () => {
  const dispose = startDashboardViews();
  try {
    const owner = event();
    await mocks.handlers.get(sync)(owner, payload);
    const contents = mocks.views[0].webContents;
    contents.executeJavaScript.mockClear();
    let finishReady!: () => void;
    contents.executeJavaScriptInIsolatedWorld.mockImplementation((_world: number, scripts: { code: string }[]) =>
      scripts[0].code.includes("dashboardReadinessAdapter")
        ? new Promise<void>((resolve) => {
            finishReady = resolve;
          })
        : Promise.resolve(),
    );
    contents.emit("did-start-navigation", {}, "https://example.com/next", false, true);
    expect(contents.loadURL).toHaveBeenCalledOnce();
    expect(owner.sender.send).toHaveBeenLastCalledWith(
      "freelens-power:dashboard-views:loading",
      expect.objectContaining({ loading: true }),
    );
    contents.emit("did-finish-load");
    await vi.waitFor(() => expect(finishReady).toBeTypeOf("function"));
    expect(contents.executeJavaScript).not.toHaveBeenCalled();
    finishReady();
    await vi.waitFor(() =>
      expect(contents.executeJavaScript).toHaveBeenCalledWith(
        'document.dispatchEvent(new Event("freelens-power:dashboard:prepared"))',
      ),
    );
    expect(owner.sender.send).toHaveBeenLastCalledWith(
      "freelens-power:dashboard-views:loading",
      expect.objectContaining({ loading: false, failed: false }),
    );
  } finally {
    dispose();
  }
});

it.each([-2, -3])("ends preparation after cached self-navigation fails with code [%s]", async (code) => {
  const dispose = startDashboardViews();
  try {
    const owner = event();
    await mocks.handlers.get(sync)(owner, payload);
    const contents = mocks.views[0].webContents;
    contents.executeJavaScript.mockClear();
    contents.emit("did-start-navigation", {}, "https://example.com/next", false, true);
    contents.emit("did-fail-load", {}, code, "Failed", "https://example.com/next", true);
    await vi.waitFor(() =>
      expect(owner.sender.send).toHaveBeenLastCalledWith(
        "freelens-power:dashboard-views:loading",
        expect.objectContaining({ loading: false, failed: true }),
      ),
    );
    expect(contents.executeJavaScript).toHaveBeenCalledWith(
      'document.dispatchEvent(new Event("freelens-power:dashboard:prepared"))',
    );
  } finally {
    dispose();
  }
});

it.each([
  false,
  true,
])("awaits scrollbar styles before revealing unfinished navigation, expanded [%s]", async (expanded) => {
  let fail!: (error: Error) => void;
  mocks.nextLoad = new Promise<void>((_resolve, reject) => {
    fail = reject;
  });
  const dispose = startDashboardViews();
  try {
    const owner = event();
    const loading = mocks.handlers.get(sync)(owner, {
      cards: [{ ...payload.cards[0], scrollbars: expanded }],
    });
    const contents = mocks.views[0].webContents;
    await vi.waitFor(() => expect(contents.insertCSS).toHaveBeenCalled());
    let finishStyles!: (key: string) => void;
    contents.insertCSS.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finishStyles = resolve;
        }),
    );
    contents.emit("dom-ready");
    await vi.waitFor(() => expect(finishStyles).toBeTypeOf("function"));
    expect(contents.insertCSS).toHaveBeenLastCalledWith(
      expect.stringContaining(expanded ? "scrollbar-width: auto" : "scrollbar-width: none"),
      { cssOrigin: "user" },
    );
    expect(contents.executeJavaScript).not.toHaveBeenCalledWith(
      'document.dispatchEvent(new Event("freelens-power:dashboard:prepared"))',
    );
    finishStyles("ready-styles");
    await loading;
    expect(contents.executeJavaScript).toHaveBeenCalledWith(
      'document.dispatchEvent(new Event("freelens-power:dashboard:prepared"))',
    );
    fail(new Error("late resource failure"));
    await Promise.resolve();
    await Promise.resolve();
    expect(owner.sender.send).toHaveBeenLastCalledWith(
      "freelens-power:dashboard-views:loading",
      expect.objectContaining({ loading: false, failed: false }),
    );
  } finally {
    dispose();
  }
});

it("shows the existing document skeleton before beginning a manual reload", async () => {
  const dispose = startDashboardViews();
  try {
    const owner = event();
    await mocks.handlers.get(sync)(owner, payload);
    const contents = mocks.views[0].webContents;
    let prepared!: () => void;
    contents.executeJavaScript.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          prepared = resolve;
        }),
    );
    const refresh = mocks.handlers.get("freelens-power:dashboard-views:reload")(owner, { id: "site" });
    expect(contents.executeJavaScript).toHaveBeenLastCalledWith(
      'document.dispatchEvent(new Event("freelens-power:dashboard:preparing"))',
    );
    expect(contents.loadURL).toHaveBeenCalledOnce();
    prepared();
    await refresh;
    expect(contents.loadURL).toHaveBeenCalledTimes(2);
  } finally {
    dispose();
  }
});

it("uses the direct main frame for all DOM preparation while WebContents script wrappers remain blocked", async () => {
  mocks.nextLoad = new Promise<void>(() => {});
  const dispose = startDashboardViews();
  try {
    const owner = event();
    const loading = mocks.handlers.get(sync)(owner, payload);
    const contents = mocks.views[0].webContents;
    contents.executeJavaScript.mockImplementation(() => new Promise(() => {}));
    contents.executeJavaScriptInIsolatedWorld.mockImplementation(() => new Promise(() => {}));
    contents.mainFrame.executeJavaScript.mockImplementation(() => Promise.resolve());
    contents.emit("dom-ready");
    await loading;
    expect(contents.executeJavaScript).not.toHaveBeenCalled();
    expect(contents.executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled();
    expect(contents.mainFrame.executeJavaScript).toHaveBeenCalledWith(
      expect.stringContaining("function dashboardSelectorAdapter"),
    );
    expect(contents.mainFrame.executeJavaScript).toHaveBeenCalledWith(
      expect.stringContaining("function dashboardReadinessAdapter"),
    );
    expect(contents.mainFrame.executeJavaScript).toHaveBeenCalledWith(
      'document.dispatchEvent(new Event("freelens-power:dashboard:prepared"))',
    );
  } finally {
    dispose();
  }
});

it.each([
  "xs",
  "s",
  "m",
  "l",
  "xl",
])("uses size [%s] to control pinned website scrollbars and reacts to size updates", async (size) => {
  runInAction(() => {
    mocks.store.cards[0].size = size;
  });
  const dispose = startDashboardViews();
  try {
    const owner = event();
    await mocks.handlers.get(sync)(owner, payload);
    await mocks.handlers.get("freelens-power:dashboard-views:pin")(owner, { id: "site", pinned: true });
    const contents = mocks.floating[0].webContents;
    contents.emit("dom-ready");
    await Promise.resolve();
    const visible = size === "l" || size === "xl";
    expect(contents.insertCSS).toHaveBeenLastCalledWith(
      expect.stringContaining(visible ? "scrollbar-width: auto" : "scrollbar-width: none"),
      { cssOrigin: "user" },
    );
    runInAction(() => {
      mocks.store.cards[0].size = visible ? "m" : "l";
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(contents.insertCSS).toHaveBeenLastCalledWith(
      expect.stringContaining(visible ? "scrollbar-width: none" : "scrollbar-width: auto"),
      { cssOrigin: "user" },
    );
  } finally {
    dispose();
  }
});

it("releases changed pinned selectors while unrelated resources keep the page loading", async () => {
  const dispose = startDashboardViews();
  try {
    const owner = event();
    await mocks.handlers.get(sync)(owner, payload);
    await mocks.handlers.get("freelens-power:dashboard-views:pin")(owner, { id: "site", pinned: true });
    const contents = mocks.floating[0].webContents;
    await vi.waitFor(() => expect(contents.executeJavaScript).toHaveBeenCalled());
    contents.executeJavaScript.mockClear();
    contents.isLoading.mockReturnValue(true);
    runInAction(() => {
      mocks.store.cards[0].selector = "#chart";
    });
    await vi.waitFor(() =>
      expect(contents.executeJavaScript).toHaveBeenCalledWith(
        'document.dispatchEvent(new Event("freelens-power:dashboard:prepared"))',
      ),
    );
  } finally {
    dispose();
  }
});

it("refreshes auto-refresh cards on activation and keeps the loading skeleton during an existing refresh", async () => {
  mocks.window.on.mockClear();
  mocks.store.cards[0].refreshEvery10Seconds = true;
  const dispose = startDashboardViews();
  try {
    const owner = event();
    await mocks.handlers.get(sync)(owner, payload);
    const view = mocks.views[0];
    const container = mocks.window.contentView.addChildView.mock.calls[0][0];
    const skeleton = container.addChildView.mock.calls[1][0];
    let loaded!: () => void;
    mocks.nextLoad = new Promise<void>((resolve) => {
      loaded = resolve;
    });
    const focus = mocks.window.on.mock.calls.find(([name]) => name === "focus")![1];
    const blur = mocks.window.on.mock.calls.find(([name]) => name === "blur")![1];
    focus();
    expect(view.webContents.loadURL).toHaveBeenCalledOnce();
    blur();
    focus();
    const refresh = mocks.handlers.get(sync)(owner, payload);
    await vi.waitFor(() => expect(view.webContents.loadURL).toHaveBeenCalledTimes(2));
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(true);
    blur();
    focus();
    const pending = mocks.handlers.get(sync)(owner, payload);
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(true);
    expect(view.webContents.loadURL).toHaveBeenCalledTimes(2);
    loaded();
    await Promise.all([refresh, pending]);
    expect(skeleton.setVisible).toHaveBeenLastCalledWith(false);
  } finally {
    dispose();
  }
});

it("reads only configured widgets from the requesting dashboard's isolated views", async () => {
  const { getDashboardAiAccess } = await import("./dashboard-ai");
  const dispose = startDashboardViews();
  const owner = event();
  await mocks.handlers.get(sync)(owner, payload);
  const contents = mocks.views[0].webContents;
  contents.executeJavaScriptInIsolatedWorld.mockResolvedValue({ text: "Healthy", truncated: false });
  const access = getDashboardAiAccess(owner.sender as any)!;
  expect(access.widgets).toEqual([{ id: "widget-1", title: "Example", url: "https://example.com/" }]);
  expect(await access.read("widget-1")).toMatchObject({ id: "widget-1", text: "Healthy" });
  expect(contents.executeJavaScriptInIsolatedWorld).toHaveBeenLastCalledWith(1005, [
    { code: expect.stringContaining("function readDashboardDocument") },
  ]);
  await expect(access.read("unknown")).rejects.toThrow("unavailable");
  await expect(access.read("site")).rejects.toThrow("unavailable");
  await expect(getDashboardAiAccess(event().sender as any)!.read("widget-1")).rejects.toThrow("unavailable");
  await mocks.handlers.get(sync)(owner, { cards: [] });
  expect(await access.read("widget-1")).toMatchObject({ text: "Healthy" });
  dispose();
  expect(getDashboardAiAccess(owner.sender as any)).toBeUndefined();
});

it("discards a widget read when its owner leaves the dashboard", async () => {
  const { getDashboardAiAccess } = await import("./dashboard-ai");
  const dispose = startDashboardViews();
  try {
    const owner = event();
    await mocks.handlers.get(sync)(owner, payload);
    const access = getDashboardAiAccess(owner.sender as any)!;
    mocks.views[0].webContents.executeJavaScriptInIsolatedWorld.mockResolvedValue({ text: "Healthy" });
    const pending = access.read("widget-1");
    owner.sender.getURL = () => "https://renderer.freelens.app/catalog";
    await expect(pending).rejects.toThrow("changed");
    await expect(access.read("widget-1")).rejects.toThrow("unavailable");
  } finally {
    dispose();
  }
});

it("loads a never-visible configured widget without changing existing card bounds or visibility", async () => {
  const { getDashboardAiAccess } = await import("./dashboard-ai");
  const dispose = startDashboardViews();
  const owner = event();
  await mocks.handlers.get(sync)(owner, payload);
  const existing = mocks.views[0];
  const existingBounds = existing.setBounds.mock.calls.length;
  const existingVisibility = existing.setVisible.mock.calls.length;
  runInAction(() => mocks.store.cards.push({ ...mocks.store.cards[0], id: "second", title: "Second" }));
  const access = getDashboardAiAccess(owner.sender as any)!;
  const pending = access.read("widget-2");
  await vi.waitFor(() => expect(mocks.views).toHaveLength(2));
  mocks.views[1].webContents.executeJavaScriptInIsolatedWorld.mockResolvedValue({
    text: "Second widget",
    truncated: false,
  });
  expect(await pending).toMatchObject({ text: "Second widget" });
  expect(existing.setBounds.mock.calls).toHaveLength(existingBounds);
  expect(existing.setVisible.mock.calls).toHaveLength(existingVisibility);
  dispose();
  runInAction(() => {
    mocks.store.cards = mocks.store.cards.filter((card) => card.id !== "second");
  });
});

it.each(["preparation", "script"])("cancels a stalled Dashboard %s without closing existing widgets", async (phase) => {
  const { getDashboardAiAccess } = await import("./dashboard-ai");
  const dispose = startDashboardViews();
  const owner = event();
  try {
    await mocks.handlers.get(sync)(owner, payload);
    const contents = mocks.views[0].webContents;
    let alias = "widget-1";
    if (phase === "preparation") {
      runInAction(() => mocks.store.cards.push({ ...mocks.store.cards[0], id: "stalled", title: "Stalled" }));
      mocks.nextLoad = new Promise(() => {});
      alias = "widget-2";
    } else contents.executeJavaScriptInIsolatedWorld.mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const pending = getDashboardAiAccess(owner.sender as any)!.read(alias, controller.signal);
    const rejected = expect(pending).rejects.toThrow("canceled");
    controller.abort(new Error("canceled"));
    await rejected;
    expect(contents.close).not.toHaveBeenCalled();
    contents.executeJavaScriptInIsolatedWorld.mockResolvedValue({ text: "Still available", truncated: false });
    expect(await getDashboardAiAccess(owner.sender as any)!.read("widget-1")).toMatchObject({
      text: "Still available",
    });
  } finally {
    dispose();
    runInAction(() => {
      mocks.store.cards = mocks.store.cards.filter((card) => card.id !== "stalled");
    });
  }
});

it.each([
  "preparation",
  "script",
])("times out a stalled Dashboard %s without closing existing widgets", async (phase) => {
  const { getDashboardAiAccess } = await import("./dashboard-ai");
  const dispose = startDashboardViews();
  const owner = event();
  try {
    await mocks.handlers.get(sync)(owner, payload);
    const contents = mocks.views[0].webContents;
    let alias = "widget-1";
    if (phase === "preparation") {
      runInAction(() => mocks.store.cards.push({ ...mocks.store.cards[0], id: "stalled", title: "Stalled" }));
      mocks.nextLoad = new Promise(() => {});
      alias = "widget-2";
    } else contents.executeJavaScriptInIsolatedWorld.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers();
    const pending = getDashboardAiAccess(owner.sender as any)!.read(alias);
    const rejected = expect(pending).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(10000);
    await rejected;
    expect(contents.close).not.toHaveBeenCalled();
  } finally {
    dispose();
    vi.useRealTimers();
    runInAction(() => {
      mocks.store.cards = mocks.store.cards.filter((card) => card.id !== "stalled");
    });
  }
});

it("reads the active pinned page instead of its hidden original", async () => {
  const { getDashboardAiAccess } = await import("./dashboard-ai");
  const dispose = startDashboardViews();
  try {
    const owner = event();
    await mocks.handlers.get(sync)(owner, payload);
    await mocks.handlers.get("freelens-power:dashboard-views:pin")(owner, { id: "site", pinned: true });
    const original = mocks.views[0].webContents;
    const pinned = mocks.floating[0].webContents;
    await vi.waitFor(() =>
      expect(pinned.executeJavaScript).toHaveBeenCalledWith(
        'document.dispatchEvent(new Event("freelens-power:dashboard:prepared"))',
      ),
    );
    original.executeJavaScriptInIsolatedWorld.mockResolvedValue({ text: "Stale original" });
    pinned.getURL.mockReturnValue("https://example.com/filtered");
    pinned.executeJavaScriptInIsolatedWorld.mockResolvedValue({ text: "Live filtered view" });
    expect(await getDashboardAiAccess(owner.sender as any)!.read("widget-1")).toMatchObject({
      text: "Live filtered view",
    });
  } finally {
    dispose();
  }
});

it.each(["close", "navigate"])("rejects pinned content when its window changes during a read: %s", async (change) => {
  const { getDashboardAiAccess } = await import("./dashboard-ai");
  const dispose = startDashboardViews();
  try {
    const owner = event();
    await mocks.handlers.get(sync)(owner, payload);
    await mocks.handlers.get("freelens-power:dashboard-views:pin")(owner, { id: "site", pinned: true });
    const floating = mocks.floating[0];
    await vi.waitFor(() =>
      expect(floating.webContents.executeJavaScript).toHaveBeenCalledWith(
        'document.dispatchEvent(new Event("freelens-power:dashboard:prepared"))',
      ),
    );
    let finish!: (value: unknown) => void;
    floating.webContents.executeJavaScriptInIsolatedWorld.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = getDashboardAiAccess(owner.sender as any)!.read("widget-1");
    if (change === "close") floating.close();
    else floating.webContents.getURL.mockReturnValue("https://example.com/changed");
    finish({ text: "Stale captured view" });
    await expect(pending).rejects.toThrow("changed");
  } finally {
    dispose();
  }
});

vi.mock("./power-ipc", async () => {
  const electron = await import("electron");
  return {
    powerIpc: {
      ...electron.ipcMain,
      sendToFrame: (frame: import("electron").WebFrameMain, channel: string, ...args: unknown[]) =>
        frame.send(channel, ...args),
      sendToContents: (sender: import("electron").WebContents, channel: string, ...args: unknown[]) =>
        sender.send(channel, ...args),
    },
  };
});

it("opens a configured catalog widget before visiting the dashboard and focuses its existing window", async () => {
  const dispose = startDashboardViews();
  const owner = event();
  owner.senderFrame.url = "https://renderer.freelens.app/catalog";
  owner.sender.getURL = () => owner.senderFrame.url;
  const open = mocks.handlers.get("freelens-power:dashboard-views:open");
  try {
    expect(await mocks.handlers.get(sync)(owner, payload)).toBeUndefined();
    expect(await open(owner, { id: "unknown" })).toBeUndefined();
    expect(await open({ ...owner, senderFrame: { url: owner.senderFrame.url } }, { id: "site" })).toBeUndefined();
    expect(mocks.views).toHaveLength(0);
    expect(await open(owner, { id: "site", url: "https://attacker.example" })).toEqual({ pinned: ["site"] });
    expect(mocks.floating).toHaveLength(1);
    expect(mocks.floating[0].webContents.loadURL).toHaveBeenCalledWith("https://example.com/");
    expect(mocks.window.contentView.addChildView.mock.calls[0][0].setVisible).toHaveBeenLastCalledWith(false);
    await open(owner, { id: "site" });
    expect(mocks.floating).toHaveLength(1);
    expect(mocks.floating[0].focus).toHaveBeenCalledOnce();
  } finally {
    dispose();
  }
});

it("synchronizes the floating auto-refresh control with saved dashboard settings and disposes it", async () => {
  const dispose = startDashboardViews();
  const owner = event();
  const upsert = vi.fn((card) =>
    runInAction(() => {
      mocks.store.cards[0] = card;
    }),
  );
  Object.assign(mocks.store, { upsertCard: upsert });
  try {
    await mocks.handlers.get(sync)(owner, payload);
    await mocks.handlers.get("freelens-power:dashboard-views:pin")(owner, { id: "site", pinned: true });
    const control = mocks.refreshControls[0];
    expect(control.enabled).toBe(false);
    control.toggle();
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ id: "site", refreshEvery10Seconds: true }));
    expect(control.update).toHaveBeenLastCalledWith(true);
    control.toggle();
    expect(control.update).toHaveBeenLastCalledWith(false);
    mocks.floating[0].close();
    expect(control.dispose).toHaveBeenCalledOnce();
    const count = upsert.mock.calls.length;
    control.toggle();
    expect(upsert).toHaveBeenCalledTimes(count);
  } finally {
    dispose();
  }
});
