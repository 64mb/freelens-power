// SPDX-License-Identifier: Apache-2.0
import { join } from "node:path";
import {
  app,
  BrowserWindow,
  type IpcMainInvokeEvent,
  nativeTheme,
  type Rectangle,
  session,
  shell,
  View,
  type WebContents,
  WebContentsView,
} from "electron";
import { reaction } from "mobx";
import { redactAiTerminalText } from "../common/ai-terminal-context";
import { sanitizeDashboardCards } from "../common/dashboard";
import { dashboardAiWidgets, dashboardDocumentReadScript } from "../common/dashboard-ai";
import { dashboardReadinessScript } from "../common/dashboard-readiness";
import { dashboardSelectorScript } from "../common/dashboard-selector";
import {
  DASHBOARD_SITE_ICONS,
  DASHBOARD_VIEWS_LOADING,
  DASHBOARD_VIEWS_OPEN,
  DASHBOARD_VIEWS_PIN,
  DASHBOARD_VIEWS_PINNED,
  DASHBOARD_VIEWS_THEME,
  type DashboardSiteIcon,
} from "../common/dashboard-views";
import { DashboardPreferencesStore } from "../common/store/dashboard-preferences-store";
import { setDashboardAiReader, waitForDashboardAiRead } from "./dashboard-ai";
import { createDashboardFloatingRefresh } from "./dashboard-floating-refresh";
import { boundedDashboardIcons, loadDashboardIcons, saveDashboardIcons } from "./dashboard-icon-cache";
import { observeDashboardNetwork } from "./dashboard-network";
import { powerIpc } from "./power-ipc";

const syncChannel = "freelens-power:dashboard-views:sync";
const reloadChannel = "freelens-power:dashboard-views:reload";
const clearChannel = "freelens-power:dashboard-views:clear";
const dashboardPath = "/extension/freelens-power/dashboard";
const websiteStyles =
  "* { scrollbar-width: none !important; } *::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }";

const expandedWebsiteStyles =
  "* { scrollbar-width: auto !important; } *::-webkit-scrollbar { display: revert !important; width: revert !important; height: revert !important; }";

function rendererUrl(value: string, dashboardOnly = false): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      (url.hostname === "renderer.freelens.app" || url.hostname.endsWith(".renderer.freelens.app")) &&
      (!dashboardOnly || url.pathname === dashboardPath)
    );
  } catch {
    return false;
  }
}
function dashboardUrl(value: string): boolean {
  return rendererUrl(value, true);
}
function webUrl(value: string): boolean {
  try {
    return ["https:", "http:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}
function rectangle(value: unknown): Rectangle | undefined {
  if (!value || typeof value !== "object") return;
  const rect = value as Rectangle;
  if (
    ![rect.x, rect.y, rect.width, rect.height].every(
      (n) => Number.isFinite(n) && Number.isInteger(n) && Math.abs(n) <= 32768,
    ) ||
    rect.width <= 0 ||
    rect.height <= 0
  )
    return;
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

type DashboardTheme = "light" | "dark";

function createDashboardSkeleton(theme?: DashboardTheme) {
  const view = new View();
  const bars = Array.from({ length: 4 }, () => {
    const bar = new View();
    bar.setBorderRadius(6);
    view.addChildView(bar);
    return bar;
  });
  const setTheme = (next?: DashboardTheme) => {
    const dark = next === undefined ? nativeTheme.shouldUseDarkColors : next === "dark";
    view.setBackgroundColor(dark ? "#202124" : "#ffffff");
    for (const bar of bars) bar.setBackgroundColor(dark ? "#393b40" : "#e8e9eb");
  };
  setTheme(theme);
  return {
    view,
    setTheme,
    layout: (width: number, height: number) => {
      view.setBounds({ x: 0, y: 0, width, height });
      bars.forEach((bar, index) => {
        bar.setBounds({
          x: 20,
          y: index === 0 ? 20 : 60 + (index - 1) * 24,
          width: Math.max(1, Math.round((width - 40) * (index === 0 ? 0.45 : 1))),
          height: index === 0 ? 20 : index === 3 ? Math.max(30, height - 128) : 12,
        });
      });
    },
  };
}

type WebsiteStyleState = {
  view: { webContents: WebContents };
  scrollbars?: boolean;
  websiteStylesKey?: string;
  websiteStylesGeneration?: number;
  websiteStylesPending?: Promise<void>;
};

type CardView = {
  container: View;
  skeleton: ReturnType<typeof createDashboardSkeleton>;
  view: WebContentsView;
  url: string;
  failed: boolean;
  loading: boolean;
  visible: boolean;
  generation: number;
  stopPreparation?: () => void;
  selector?: string;
  scrollbars?: boolean;
  websiteStylesKey?: string;
  websiteStylesGeneration?: number;
  websiteStylesPending?: Promise<void>;
  pending?: Promise<void>;
  requestedNavigation?: boolean;
  nativeNavigation?: { finish: () => void; fail: () => void };
  favicon?: string;
  faviconRequest?: AbortController;
  refreshTimer?: ReturnType<typeof setTimeout>;
  refreshInterval?: number;
  refreshGeneration?: number;
  floating?: BrowserWindow;
  floatingStyles?: WebsiteStyleState;
  floatingSkeleton?: ReturnType<typeof createDashboardSkeleton>;
  floatingRefresh?: ReturnType<typeof createDashboardFloatingRefresh>;
  floatingPreparation?: {
    refresh: () => Promise<boolean>;
    selectorChanged: () => void;
    stop: () => void;
    isPreparing: () => boolean;
    generation: () => number;
  };
};
type Owner = { window: BrowserWindow; cards: Map<string, CardView>; cleanup: () => void };

async function applyWebsiteStyles(card: WebsiteStyleState): Promise<void> {
  let pending = updateWebsiteStyles(card);
  card.websiteStylesPending = pending;
  do {
    await pending;
    const latest = card.websiteStylesPending;
    if (!latest || latest === pending) return;
    pending = latest;
  } while (true);
}

async function updateWebsiteStyles(card: WebsiteStyleState): Promise<void> {
  const contents = card.view.webContents;
  const generation = (card.websiteStylesGeneration ?? 0) + 1;
  card.websiteStylesGeneration = generation;
  const previous = card.websiteStylesKey;
  card.websiteStylesKey = undefined;
  if (contents.isDestroyed()) return;
  if (previous) await contents.removeInsertedCSS(previous).catch(() => {});
  if (card.websiteStylesGeneration !== generation || contents.isDestroyed()) return;
  const key = await contents
    .insertCSS(card.scrollbars ? expandedWebsiteStyles : websiteStyles, { cssOrigin: "user" })
    .catch(() => undefined);
  if (!key) return;
  if (card.websiteStylesGeneration === generation && !contents.isDestroyed()) card.websiteStylesKey = key;
  else if (!contents.isDestroyed()) await contents.removeInsertedCSS(key).catch(() => {});
}

async function waitForReadiness(
  contents: WebContents,
  _network: ReturnType<typeof observeDashboardNetwork>,
  selector: () => string | undefined,
  current: () => boolean,
): Promise<void> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        if (!current()) return;
        await contents.mainFrame.executeJavaScript(dashboardSelectorScript(selector())).catch(() => {});
        if (!current()) return;
        await contents.mainFrame.executeJavaScript(dashboardReadinessScript(selector()));
      })().catch(() => new Promise<void>((resolve) => setTimeout(resolve, 200))),
      new Promise<void>((resolve) => {
        deadline = setTimeout(resolve, 8500);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

async function prepareDashboardPage(contents: WebContents): Promise<void> {
  if (contents.isDestroyed()) return;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      contents.mainFrame
        .executeJavaScript('document.dispatchEvent(new Event("freelens-power:dashboard:preparing"))')
        .catch(() => {}),
      new Promise<void>((resolve) => {
        deadline = setTimeout(resolve, 250);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

function releaseDashboardPage(contents: WebContents): Promise<unknown> {
  if (contents.isDestroyed()) return Promise.resolve();
  return contents.mainFrame
    .executeJavaScript('document.dispatchEvent(new Event("freelens-power:dashboard:prepared"))')
    .catch(() => {});
}

export function startDashboardViews(onIconsChanged: (icons: DashboardSiteIcon[]) => void = () => {}): () => void {
  const websiteSession = session.fromPartition("persist:freelens-power-websites");
  websiteSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  websiteSession.setPermissionCheckHandler(() => false);
  const owners = new Map<WebContents, Owner>();
  const icons = new Map<string, DashboardSiteIcon>();
  setDashboardAiReader((sender) => {
    const onDashboard = () => !sender.isDestroyed() && dashboardUrl(sender.getURL());
    if (!onDashboard()) return;
    const cards = sanitizeDashboardCards(
      DashboardPreferencesStore.getInstanceOrCreate<DashboardPreferencesStore>().cards,
    );
    return {
      widgets: dashboardAiWidgets(cards),
      read: async (alias, signal) => {
        signal?.throwIfAborted();
        if (!onDashboard()) throw new Error("Widget is unavailable");
        const index = /^widget-[1-9][0-9]*$/.test(alias) ? Number(alias.slice(7)) - 1 : -1;
        const snapshot = cards.slice(0, 100)[index];
        if (!snapshot) throw new Error("Widget is unavailable");
        const id = snapshot.id;
        const configured = sanitizeDashboardCards(
          DashboardPreferencesStore.getInstanceOrCreate<DashboardPreferencesStore>().cards,
        ).find((item) => item.id === id);
        if (!configured || configured.url !== snapshot.url || configured.selector !== snapshot.selector)
          throw new Error("Widget is unavailable");
        if (owners.has(sender) && !owners.get(sender)?.cards.has(id)) {
          await waitForDashboardAiRead(
            syncViews(
              { sender, senderFrame: sender.mainFrame } as IpcMainInvokeEvent,
              {
                cards: [
                  {
                    id,
                    bounds: { x: 0, y: 0, width: 1024, height: 768 },
                    clip: { x: 0, y: 0, width: 1024, height: 768 },
                  },
                ],
              },
              true,
            ),
            signal,
          );
          signal?.throwIfAborted();
        }
        const owner = owners.get(sender);
        const card = owner?.cards.get(id);
        if (
          !configured ||
          !card ||
          card.url !== configured.url ||
          (card.floating
            ? card.floating.isDestroyed() || card.floatingPreparation?.isPreparing()
            : card.failed || card.loading) ||
          !onDashboard() ||
          card.view.webContents.isDestroyed()
        )
          throw new Error("Widget is unavailable");
        const generation = card.generation;
        const floating = card.floating;
        const floatingPreparation = card.floatingPreparation;
        const floatingGeneration = floatingPreparation?.generation();
        const contents = floating ? floating.webContents : card.view.webContents;
        if (contents.isDestroyed() || contents.isLoading()) throw new Error("Widget is unavailable");
        const pageUrl = contents.getURL();
        const result = (await waitForDashboardAiRead(
          contents.executeJavaScriptInIsolatedWorld(1005, [{ code: dashboardDocumentReadScript(configured.selector) }]),
          signal,
        )) as { text?: unknown; truncated?: unknown } | undefined;
        signal?.throwIfAborted();
        const latest = sanitizeDashboardCards(
          DashboardPreferencesStore.getInstanceOrCreate<DashboardPreferencesStore>().cards,
        ).find((item) => item.id === id);
        if (!latest || latest.url !== snapshot.url || latest.selector !== snapshot.selector)
          throw new Error("Widget changed during read");
        if (
          !onDashboard() ||
          owners.get(sender) !== owner ||
          owner?.cards.get(id) !== card ||
          card.url !== configured.url ||
          card.generation !== generation ||
          card.floating !== floating ||
          floating?.isDestroyed() ||
          card.floatingPreparation !== floatingPreparation ||
          floatingPreparation?.generation() !== floatingGeneration ||
          floatingPreparation?.isPreparing() ||
          contents.isDestroyed() ||
          contents.isLoading() ||
          contents.getURL() !== pageUrl
        )
          throw new Error("Widget changed during read");
        if (!result || typeof result.text !== "string") throw new Error("Invalid widget content");
        return {
          id: alias,
          text: redactAiTerminalText(result.text.slice(0, 24000)),
          truncated: result.truncated === true,
          source: "untrusted visible widget text",
        };
      },
    };
  });

  const remove = (owner: Owner, id: string) => {
    const card = owner.cards.get(id);
    if (!card) return;
    owner.cards.delete(id);
    card.nativeNavigation?.fail();
    card.stopPreparation?.();
    card.websiteStylesGeneration = (card.websiteStylesGeneration ?? 0) + 1;
    card.faviconRequest?.abort();
    clearTimeout(card.refreshTimer);
    card.floatingPreparation?.stop();
    card.floating?.destroy();
    card.floating = undefined;
    if (!owner.window.isDestroyed()) owner.window.contentView.removeChildView(card.container);
    if (!card.view.webContents.isDestroyed()) card.view.webContents.close();
  };
  const clear = (sender: WebContents) => {
    const owner = owners.get(sender);
    if (!owner) return;
    owners.delete(sender);
    for (const id of owner.cards.keys()) remove(owner, id);
    owner.cleanup();
  };
  const hide = (sender: WebContents) => {
    for (const card of owners.get(sender)?.cards.values() ?? []) {
      card.visible = false;
      card.container.setVisible(false);
    }
  };
  const configuredCards = () =>
    sanitizeDashboardCards(DashboardPreferencesStore.getInstanceOrCreate<DashboardPreferencesStore>().cards);
  const cachePath = join(app.getPath("userData"), "freelens-power", "dashboard-icons.json");
  const ready = loadDashboardIcons(cachePath).then((saved) => {
    const configured = configuredCards();
    for (const icon of saved) {
      if (!icons.has(icon.id) && configured.some((card) => card.id === icon.id && card.url === icon.pageUrl))
        icons.set(icon.id, icon);
    }
  });
  let writes = ready;
  const persistIcons = () => {
    writes = writes
      .then(async () => {
        const configured = configuredCards();
        const bounded = boundedDashboardIcons(
          [...icons.values()].filter((icon) =>
            configured.some((card) => card.id === icon.id && card.url === icon.pageUrl),
          ),
        );
        icons.clear();
        for (const icon of bounded) icons.set(icon.id, icon);
        onIconsChanged(bounded);
        await saveDashboardIcons(cachePath, bounded);
      })
      .catch(() => {});
  };
  persistIcons();
  const publishLoading = (card: CardView) => {
    for (const [sender, owner] of owners) {
      const id = [...owner.cards].find(([, candidate]) => candidate === card)?.[0];
      if (
        !id ||
        sender.isDestroyed() ||
        !dashboardUrl(sender.mainFrame.url) ||
        !dashboardUrl(sender.getURL()) ||
        !configuredCards().some((configured) => configured.id === id && configured.url === card.url)
      )
        continue;
      powerIpc.sendToContents(sender, DASHBOARD_VIEWS_LOADING, {
        id,
        url: card.url,
        loading: card.loading,
        failed: card.failed,
      });
    }
  };
  const reload = (card: CardView, configuredUrl: string, initial = false, navigation?: Promise<void>) => {
    const current = card.view.webContents.getURL();
    const target = !initial && card.url === configuredUrl && webUrl(current) ? current : configuredUrl;
    const prepareExisting = !initial && !navigation && !card.loading && !card.failed && webUrl(current);
    card.faviconRequest?.abort();
    if (!navigation) card.nativeNavigation?.fail();
    card.url = configuredUrl;
    card.failed = false;
    card.loading = true;
    card.stopPreparation?.();
    const contents = card.view.webContents;
    const backgroundThrottling = contents.getBackgroundThrottling();
    if (backgroundThrottling) contents.setBackgroundThrottling(false);
    const network = observeDashboardNetwork(card.view.webContents);
    let stopped = false;
    let documentReady: (() => void) | undefined;
    const stopPreparation = () => {
      if (stopped) return;
      stopped = true;
      network.dispose();
      contents.removeListener("destroyed", stopPreparation);
      if (documentReady) contents.removeListener("dom-ready", documentReady);
      if (!contents.isDestroyed() && backgroundThrottling && !contents.getBackgroundThrottling())
        contents.setBackgroundThrottling(backgroundThrottling);
      if (card.stopPreparation === stopPreparation) card.stopPreparation = undefined;
    };
    card.stopPreparation = stopPreparation;
    contents.once("destroyed", stopPreparation);
    const generation = ++card.generation;
    card.skeleton.view.setVisible(true);
    card.container.setVisible(card.visible && !card.floating);
    publishLoading(card);
    const settled = (failed: boolean) => {
      if (card.generation !== generation || card.view.webContents.isDestroyed()) return;
      card.failed = failed;
      card.loading = false;
      card.skeleton.view.setVisible(false);
      for (const [sender, owner] of owners) {
        if (![...owner.cards.values()].includes(card)) continue;
        card.container.setVisible(card.visible && !card.floating && !failed && dashboardUrl(sender.getURL()));
      }
      publishLoading(card);
    };
    const load = () => {
      if (
        card.generation !== generation ||
        card.view.webContents.isDestroyed() ||
        ![...owners.values()].some((owner) => [...owner.cards.values()].includes(card))
      )
        return Promise.resolve();
      if (navigation) return navigation;
      const navigate = () => {
        if (card.generation !== generation || contents.isDestroyed()) return Promise.resolve();
        card.requestedNavigation = true;
        return contents.loadURL(target).finally(() => {
          if (card.generation === generation) card.requestedNavigation = false;
        });
      };
      return prepareExisting ? prepareDashboardPage(contents).then(navigate) : navigate();
    };
    const ready = new Promise<void>((resolve) => {
      documentReady = resolve;
      contents.once("dom-ready", documentReady);
    });
    card.pending = Promise.race([load(), ready]).then(
      async () => {
        let preparing = true;
        const current = () =>
          preparing &&
          card.generation === generation &&
          !card.view.webContents.isDestroyed() &&
          [...owners.values()].some((owner) => [...owner.cards.values()].includes(card));
        try {
          await waitForReadiness(contents, network, () => card.selector, current);
          if (current()) await applyWebsiteStyles(card);
          if (current()) await releaseDashboardPage(contents);
        } finally {
          preparing = false;
          stopPreparation();
        }
        settled(false);
      },
      () => {
        if (card.generation === generation) void releaseDashboardPage(contents);
        stopPreparation();
        settled(true);
      },
    );
    return card.pending;
  };
  const applySelector = (card: { view: { webContents: WebContents }; selector?: string }) => {
    if (card.view.webContents.isDestroyed()) return Promise.resolve();
    return card.view.webContents.mainFrame.executeJavaScript(dashboardSelectorScript(card.selector)).catch(() => {});
  };
  const refreshTimers = () => {
    const configured = configuredCards();
    for (const [id, icon] of icons) {
      if (!configured.some((card) => card.id === id && card.url === icon.pageUrl)) {
        icons.delete(id);
        persistIcons();
      }
    }
    for (const [sender, owner] of owners) {
      for (const [id, card] of owner.cards) {
        const setting = configured.find((item) => item.id === id);
        if (!setting || setting.url !== card.url) {
          remove(owner, id);
          continue;
        }
        if (card.selector !== setting.selector) {
          card.selector = setting.selector;
          applySelector(card);
          card.floatingPreparation?.selectorChanged();
        }
        if (card.floating && !card.floating.isDestroyed()) card.floating.setTitle(setting.title);
        card.floatingRefresh?.update(setting.refreshEvery10Seconds === true);
        if (card.floatingStyles) {
          const scrollbars = setting.size === "l" || setting.size === "xl";
          if (card.floatingStyles.scrollbars !== scrollbars) {
            card.floatingStyles.scrollbars = scrollbars;
            void applyWebsiteStyles(card.floatingStyles);
          }
        }
        const interval = setting.refreshEvery10Seconds ? 10000 : setting.autoRefresh ? 600000 : undefined;
        if (card.refreshInterval === interval) continue;
        clearTimeout(card.refreshTimer);
        card.refreshTimer = undefined;
        card.refreshInterval = interval;
        const refreshGeneration = (card.refreshGeneration ?? 0) + 1;
        card.refreshGeneration = refreshGeneration;
        if (!interval) continue;
        const schedule = () => {
          if (
            owners.get(sender) !== owner ||
            owner.cards.get(id) !== card ||
            card.refreshGeneration !== refreshGeneration
          )
            return;
          if (card.loading && card.pending) {
            void card.pending.then(schedule);
            return;
          }
          card.refreshTimer = setTimeout(tick, interval);
        };
        const tick = async () => {
          try {
            const latest = configuredCards().find((item) => item.id === id);
            if (
              owners.get(sender) !== owner ||
              owner.cards.get(id) !== card ||
              !latest ||
              latest.url !== card.url ||
              (latest.refreshEvery10Seconds ? 10000 : latest.autoRefresh ? 600000 : undefined) !== interval ||
              card.view.webContents.isDestroyed()
            )
              return;
            if (card.loading) {
              await card.pending;
              return;
            }
            if (latest.refreshEvery10Seconds) {
              if (card.floating) {
                if (card.floating.isDestroyed() || card.floatingPreparation?.isPreparing()) return;
                await Promise.all([reload(card, latest.url), card.floatingPreparation?.refresh()]);
              } else if (card.visible && dashboardUrl(sender.getURL())) await reload(card, latest.url);
            } else if (!card.floating && !dashboardUrl(sender.getURL())) await reload(card, latest.url);
          } finally {
            schedule();
          }
        };
        schedule();
      }
    }
  };
  const stopSettingsReaction = reaction(
    () =>
      JSON.stringify(
        configuredCards().map(({ id, title, url, size, autoRefresh, refreshEvery10Seconds, selector }) => ({
          id,
          title,
          url,
          size,
          autoRefresh,
          refreshEvery10Seconds,
          selector,
        })),
      ),
    refreshTimers,
  );
  const themes = new WeakMap<WebContents, DashboardTheme>();
  const applyCoverTheme = (contents: WebContents, theme?: DashboardTheme) => {
    if (!theme || contents.isDestroyed()) return;
    void contents.mainFrame
      .executeJavaScript(`document.dispatchEvent(new Event("freelens-power:dashboard:theme-${theme}"))`)
      .catch(() => {});
  };
  const themeArguments = (sender: WebContents) => {
    const theme = themes.get(sender);
    return theme ? [`--freelens-power-dashboard-theme=${theme}`] : [];
  };
  const trustedRenderer = (event: IpcMainInvokeEvent) =>
    event.senderFrame === event.sender.mainFrame &&
    rendererUrl(event.senderFrame?.url ?? "") &&
    rendererUrl(event.sender.getURL());
  const trusted = (event: IpcMainInvokeEvent) =>
    event.senderFrame === event.sender.mainFrame &&
    dashboardUrl(event.senderFrame?.url ?? "") &&
    dashboardUrl(event.sender.getURL());
  powerIpc.handle(DASHBOARD_VIEWS_THEME, (event, theme: unknown) => {
    if (!trustedRenderer(event) || (theme !== "light" && theme !== "dark")) return;
    themes.set(event.sender, theme);
    for (const card of owners.get(event.sender)?.cards.values() ?? []) {
      card.skeleton.setTheme(theme);
      card.floatingSkeleton?.setTheme(theme);
      card.floatingRefresh?.setTheme(theme);
      applyCoverTheme(card.view.webContents, theme);
      if (card.floating && !card.floating.isDestroyed()) applyCoverTheme(card.floating.webContents, theme);
    }
  });
  powerIpc.handle(DASHBOARD_SITE_ICONS, async (event) => {
    if (
      event.senderFrame !== event.sender.mainFrame ||
      !rendererUrl(event.senderFrame?.url ?? "") ||
      !rendererUrl(event.sender.getURL()) ||
      !BrowserWindow.fromWebContents(event.sender)
    )
      return [];
    await ready;
    return configuredCards().flatMap((card) => {
      const icon = icons.get(card.id);
      return icon?.pageUrl === card.url ? [icon] : [];
    });
  });
  const syncViews = async (event: IpcMainInvokeEvent, payload: unknown, prepareHidden = false) => {
    if (!(prepareHidden ? trustedRenderer(event) : trusted(event))) return;
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed()) return;
    const requested =
      payload && typeof payload === "object" && "cards" in payload && Array.isArray(payload.cards) ? payload.cards : [];
    const cards = sanitizeDashboardCards(
      DashboardPreferencesStore.getInstanceOrCreate<DashboardPreferencesStore>().cards,
    );
    let owner = owners.get(event.sender);
    if (!owner) {
      const sender = event.sender;
      const navigation = (_event: unknown, url: string) => {
        if (!dashboardUrl(url)) hide(sender);
      };
      const destroyed = () => clear(sender);
      sender.on("did-navigate", navigation);
      sender.on("did-navigate-in-page", navigation);
      sender.on("destroyed", destroyed);
      owner = {
        window,
        cards: new Map(),
        cleanup: () => {
          sender.removeListener("did-navigate", navigation);
          sender.removeListener("did-navigate-in-page", navigation);
          sender.removeListener("destroyed", destroyed);
        },
      };
      owners.set(sender, owner);
      const activeOwner = owner;
      let backgrounded = false;
      const blur = () => {
        backgrounded = true;
      };
      const focus = () => {
        if (!backgrounded) return;
        backgrounded = false;
        if (!dashboardUrl(sender.getURL())) return;
        for (const [id, card] of activeOwner.cards) {
          const configured = configuredCards().find((item) => item.id === id);
          if (!card.visible || card.floating || !configured) continue;
          card.skeleton.view.setVisible(card.loading);
          card.container.setVisible(!card.failed || card.loading);
          if ((configured.refreshEvery10Seconds || configured.autoRefresh) && !card.loading)
            void reload(card, configured.url);
        }
      };
      window.on("blur", blur);
      window.on("focus", focus);
      const cleanup = owner.cleanup;
      owner.cleanup = () => {
        window.removeListener("blur", blur);
        window.removeListener("focus", focus);
        cleanup();
      };
    }
    if (payload && typeof payload === "object" && "hidden" in payload && payload.hidden === true) {
      hide(event.sender);
      return { failed: [], pinned: [...owner.cards].filter(([, card]) => card.floating).map(([id]) => id) };
    }
    const visible = new Set<string>();
    for (const item of requested.slice(0, cards.length)) {
      if (!item || typeof item !== "object" || typeof item.id !== "string" || visible.has(item.id)) continue;
      const configured = cards.find((card) => card.id === item.id);
      const bounds = rectangle(item.bounds);
      const clip = rectangle(item.clip);
      if (
        !configured ||
        !bounds ||
        !clip ||
        clip.x < bounds.x ||
        clip.y < bounds.y ||
        clip.x + clip.width > bounds.x + bounds.width ||
        clip.y + clip.height > bounds.y + bounds.height
      )
        continue;
      visible.add(item.id);
      let card = owner.cards.get(item.id);
      if (card?.floating) {
        card.visible = false;
        card.container.setVisible(false);
        continue;
      }
      if (!card) {
        const container = new View();
        container.setBackgroundColor("#00000000");
        if (prepareHidden) container.setVisible(false);
        const view = new WebContentsView({
          webPreferences: {
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            partition: "persist:freelens-power-websites",
            preload: join(import.meta.dirname, "dashboard-preload.cjs"),
            additionalArguments: themeArguments(event.sender),
          },
        });
        view.setBackgroundColor("#00000000");
        view.webContents.setWindowOpenHandler(({ url }) => {
          if (webUrl(url)) void shell.openExternal(url).catch(() => {});
          return { action: "deny" };
        });
        const navigation = (event: Electron.Event, url: string) => {
          if (!webUrl(url)) event.preventDefault();
        };
        view.webContents.on("will-navigate", navigation);
        view.webContents.on("will-redirect", navigation);
        view.webContents.on("will-frame-navigate", (event) => {
          if (!webUrl(event.url)) event.preventDefault();
        });
        container.addChildView(view);
        const skeleton = createDashboardSkeleton(themes.get(event.sender));
        container.addChildView(skeleton.view);
        window.contentView.addChildView(container);
        card = { container, skeleton, view, url: "", failed: false, loading: false, visible: false, generation: 0 };
        owner.cards.set(item.id, card);
        const created = card;
        view.webContents.on("before-input-event", (_event, input: Electron.Input) => {
          if (
            input.type !== "keyDown" ||
            input.key !== "Escape" ||
            owners.get(event.sender) !== owner ||
            owner.cards.get(item.id) !== created ||
            !trusted(event)
          )
            return;
          powerIpc.sendToContents(event.sender, "freelens-power:dashboard-escape");
        });
        created.selector = configured.selector;
        view.webContents.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
          if (!mainFrame) return;
          if (created.requestedNavigation) {
            created.requestedNavigation = false;
            return;
          }
          created.nativeNavigation?.fail();
          const navigation = new Promise<void>((resolve, reject) => {
            created.nativeNavigation = {
              finish: () => {
                created.nativeNavigation = undefined;
                resolve();
              },
              fail: () => {
                created.nativeNavigation = undefined;
                reject(new Error("dashboard navigation failed"));
              },
            };
          });
          if (inPlace)
            void view.webContents.mainFrame
              .executeJavaScript('document.dispatchEvent(new Event("freelens-power:dashboard:preparing"))')
              .catch(() => {});
          void reload(created, created.url, false, navigation);
          if (inPlace) created.nativeNavigation?.finish();
        });
        const sender = event.sender;
        view.webContents.on("dom-ready", () => applyCoverTheme(view.webContents, themes.get(sender)));
        view.webContents.on("did-finish-load", () => {
          void applyWebsiteStyles(created);
          void applySelector(created);
          created.nativeNavigation?.finish();
        });
        view.webContents.on("did-fail-load", (_event, code, _description, _url, mainFrame) => {
          if (!mainFrame || (code === -3 && view.webContents.isLoading())) return;
          created.nativeNavigation?.fail();
        });
        view.webContents.on("page-favicon-updated", (_event, favicons: string[]) => {
          const favicon = favicons.find((value) => {
            if (!webUrl(value)) return false;
            const parsed = new URL(value);
            return !parsed.username && !parsed.password;
          });
          if (!favicon || owners.get(event.sender) !== owner || owner.cards.get(item.id) !== created) return;
          created.faviconRequest?.abort();
          const request = new AbortController();
          created.faviconRequest = request;
          created.favicon = favicon;
          const publish = (url: string) => {
            if (
              request.signal.aborted ||
              owners.get(event.sender) !== owner ||
              owner.cards.get(item.id) !== created ||
              event.senderFrame !== event.sender.mainFrame
            )
              return;
            created.favicon = url;
            if (
              url.startsWith("data:") &&
              configuredCards().some((card) => card.id === item.id && card.url === created.url)
            ) {
              icons.set(item.id, { id: item.id, pageUrl: created.url, dataUrl: url });
              persistIcons();
              if (rendererUrl(event.senderFrame?.url ?? "") && rendererUrl(event.sender.getURL()))
                powerIpc.sendToContents(event.sender, DASHBOARD_SITE_ICONS);
            }
            if (!trusted(event)) return;
            powerIpc.sendToContents(event.sender, DASHBOARD_SITE_ICONS);
          };
          publish(favicon);
          const timeout = setTimeout(() => request.abort(), 5000);
          void (async () => {
            let current = favicon;
            for (let redirects = 0; redirects <= 5; redirects++) {
              const response = await websiteSession.fetch(current, {
                signal: request.signal,
                redirect: "manual",
                credentials: "include",
              });
              if (response.status >= 300 && response.status < 400) {
                await response.body?.cancel();
                const location = response.headers.get("location");
                if (!location) return;
                const next = new URL(location, current);
                if (!webUrl(next.href) || next.username || next.password) return;
                current = next.href;
                continue;
              }
              const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
              if (
                !response.ok ||
                !mime ||
                ![
                  "image/png",
                  "image/jpeg",
                  "image/gif",
                  "image/webp",
                  "image/x-icon",
                  "image/vnd.microsoft.icon",
                  "image/svg+xml",
                ].includes(mime) ||
                Number(response.headers.get("content-length")) > 524288
              ) {
                await response.body?.cancel();
                return;
              }
              const reader = response.body?.getReader();
              if (!reader) return;
              const chunks: Uint8Array[] = [];
              let size = 0;
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                size += value.length;
                if (size > 524288) {
                  await reader.cancel();
                  return;
                }
                chunks.push(value);
              }
              if (size) publish(`data:${mime};base64,${Buffer.concat(chunks).toString("base64")}`);
              return;
            }
          })()
            .catch(() => {})
            .finally(() => clearTimeout(timeout));
        });
      }
      if (card.scrollbars !== (item.scrollbars === true)) {
        card.scrollbars = item.scrollbars === true;
        void applyWebsiteStyles(card);
      }
      card.visible = !prepareHidden;
      card.skeleton.view.setVisible(card.loading);
      card.container.setVisible(!prepareHidden && !card.failed && (card.loading || card.url === configured.url));
      const zoom = event.sender.getZoomFactor();
      card.container.setBorderRadius(Math.round(12 * zoom));
      card.view.setBorderRadius(Math.round(12 * zoom));
      const scale = (rect: Rectangle): Rectangle => ({
        x: Math.round(rect.x * zoom),
        y: Math.round(rect.y * zoom),
        width: Math.round(rect.width * zoom),
        height: Math.round(rect.height * zoom),
      });
      card.container.setBounds(scale(clip));
      card.skeleton.layout(Math.round(clip.width * zoom), Math.round(clip.height * zoom));
      card.view.setBounds(
        scale({ x: bounds.x - clip.x, y: bounds.y - clip.y, width: bounds.width, height: bounds.height }),
      );
      if (card.url !== configured.url) {
        card.favicon = undefined;
        card.faviconRequest?.abort();
        void reload(card, configured.url, true);
      }
      publishLoading(card);
      if (card.favicon) powerIpc.sendToContents(event.sender, DASHBOARD_SITE_ICONS);
    }
    for (const [id, card] of owner.cards) {
      if (!cards.some((configured) => configured.id === id)) remove(owner, id);
      else if (!prepareHidden && !visible.has(id)) {
        card.visible = false;
        card.container.setVisible(false);
      }
    }
    refreshTimers();
    await Promise.all([...owner.cards.values()].map((card) => card.pending));
    return {
      failed: [...owner.cards.entries()].filter(([, card]) => card.failed).map(([id]) => id),
      pinned: [...owner.cards].filter(([, card]) => card.floating).map(([id]) => id),
    };
  };
  powerIpc.handle(syncChannel, (event, payload: unknown) => syncViews(event, payload));
  const publishPinned = (sender: WebContents, owner: Owner) => {
    if (!sender.isDestroyed())
      powerIpc.sendToContents(
        sender,
        DASHBOARD_VIEWS_PINNED,
        [...owner.cards].filter(([, card]) => card.floating).map(([id]) => id),
      );
  };
  const setPinned = (event: IpcMainInvokeEvent, payload: unknown) => {
    if (
      !payload ||
      typeof payload !== "object" ||
      !("id" in payload) ||
      typeof payload.id !== "string" ||
      !(("pinned" in payload && typeof payload.pinned === "boolean") || ("focus" in payload && payload.focus === true))
    )
      return;
    const id = payload.id;
    const owner = owners.get(event.sender);
    const card = owner?.cards.get(payload.id);
    const configured = configuredCards().find((item) => item.id === payload.id);
    if (
      !owner ||
      !card ||
      !configured ||
      card.url !== configured.url ||
      owner.window.isDestroyed() ||
      BrowserWindow.fromWebContents(event.sender) !== owner.window ||
      card.view.webContents.isDestroyed()
    )
      return;
    if ("focus" in payload && payload.focus === true) {
      card.floating?.show();
      card.floating?.focus();
    } else if (!("pinned" in payload) || !payload.pinned) {
      card.floating?.close();
    } else if (!card.floating) {
      const floating = new BrowserWindow({
        title: configured.title,
        width: 800,
        height: 600,
        minWidth: 240,
        minHeight: 160,
        resizable: true,
        alwaysOnTop: true,
        autoHideMenuBar: true,
        show: false,
        webPreferences: {
          nodeIntegration: false,
          nodeIntegrationInSubFrames: false,
          contextIsolation: true,
          sandbox: true,
          webSecurity: true,
          partition: "persist:freelens-power-websites",
          preload: join(import.meta.dirname, "dashboard-preload.cjs"),
          additionalArguments: themeArguments(event.sender),
        },
      });
      floating.setMenu(null);
      floating.setAlwaysOnTop(true, "floating");
      floating.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      card.floating = floating;
      card.container.setVisible(false);
      const contents = floating.webContents;
      const floatingStyles: WebsiteStyleState = {
        view: { webContents: contents },
        scrollbars: configured.size === "l" || configured.size === "xl",
      };
      card.floatingStyles = floatingStyles;
      contents.setWindowOpenHandler(({ url }) => {
        if (webUrl(url)) void shell.openExternal(url).catch(() => {});
        return { action: "deny" };
      });
      const navigation = (event: Electron.Event, url: string) => {
        if (!webUrl(url)) event.preventDefault();
      };
      contents.on("will-navigate", navigation);
      contents.on("will-redirect", navigation);
      contents.on("will-frame-navigate", (event) => {
        if (!webUrl(event.url)) event.preventDefault();
      });
      contents.on("page-title-updated", (event) => event.preventDefault());
      contents.on("will-prevent-unload", (event) => event.preventDefault());
      const sender = event.sender;
      contents.on("dom-ready", () => applyCoverTheme(contents, themes.get(sender)));
      const loadingSkeleton = createDashboardSkeleton(themes.get(sender));
      card.floatingSkeleton = loadingSkeleton;
      const skeleton = loadingSkeleton.view;
      const layoutSkeleton = () => {
        const { width, height } = floating.getContentBounds();
        loadingSkeleton.layout(width, height);
      };
      floating.contentView.addChildView(skeleton);
      floating.on("resize", layoutSkeleton);
      layoutSkeleton();
      let generation = 0;
      let floatingPreparing = false;
      let stopPreparation = () => {};
      let finishLoad: (() => Promise<boolean>) | undefined;
      const begin = () => {
        stopPreparation();
        floatingPreparing = true;
        const token = ++generation;
        const backgroundThrottling = contents.getBackgroundThrottling();
        if (backgroundThrottling) contents.setBackgroundThrottling(false);
        const network = observeDashboardNetwork(contents);
        let active = true;
        let finishing: Promise<boolean> | undefined;
        const current = () => active && generation === token && card.floating === floating && !contents.isDestroyed();
        skeleton.setVisible(true);
        stopPreparation = () => {
          if (!active) return;
          active = false;
          floatingPreparing = false;
          network.dispose();
          if (!contents.isDestroyed() && backgroundThrottling) contents.setBackgroundThrottling(true);
        };
        const stop = stopPreparation;
        const finish = () => {
          finishing ??= (async () => {
            await waitForReadiness(contents, network, () => card.selector, current);
            if (!current()) return false;
            await applyWebsiteStyles(floatingStyles);
            if (!current()) return false;
            await releaseDashboardPage(contents);
            if (!current()) return false;
            skeleton.setVisible(false);
            stop();
            return false;
          })();
          return finishing;
        };
        finishLoad = finish;
        return {
          finish,
          fail: () => {
            if (current()) {
              void releaseDashboardPage(contents);
              skeleton.setVisible(false);
              stop();
            }
          },
        };
      };
      const refresh = () => {
        const preparation = begin();
        const current = contents.getURL();
        let documentReady: () => void;
        const ready = new Promise<boolean>((resolve) => {
          documentReady = () => {
            void (finishLoad?.() ?? Promise.resolve(false)).then(resolve);
          };
          contents.once("dom-ready", documentReady);
        });
        const loading = prepareDashboardPage(contents)
          .then(() => contents.loadURL(webUrl(current) ? current : configured.url))
          .then(
            () => finishLoad?.() ?? false,
            () => {
              preparation.fail();
              return !contents.isDestroyed();
            },
          );
        return Promise.race([loading, ready]).finally(() => {
          contents.removeListener("dom-ready", documentReady);
        });
      };
      card.floatingPreparation = {
        refresh,
        isPreparing: () => floatingPreparing,
        generation: () => generation,
        selectorChanged: () => {
          const preparation = begin();
          void preparation.finish();
        },
        stop: () => {
          ++generation;
          stopPreparation();
        },
      };
      contents.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
        if (!mainFrame) return;
        const preparation = begin();
        if (inPlace) void preparation.finish();
      });
      contents.on("dom-ready", () => {
        void applyWebsiteStyles(floatingStyles);
        if (!contents.isDestroyed()) void finishLoad?.();
      });
      contents.on("did-finish-load", () => {
        void applyWebsiteStyles(floatingStyles);
        if (!contents.isDestroyed()) void finishLoad?.();
      });
      contents.on("did-fail-load", (_event, code, _description, _url, mainFrame) => {
        if (!mainFrame || code === -3) return;
        stopPreparation();
        void releaseDashboardPage(contents);
        skeleton.setVisible(false);
      });
      contents.once("destroyed", () => {
        ++generation;
        stopPreparation();
      });
      card.floatingRefresh = createDashboardFloatingRefresh(
        floating,
        configured.refreshEvery10Seconds === true,
        () => {
          const latest = configuredCards().find((item) => item.id === id && item.url === card.url);
          if (card.floating !== floating || floating.isDestroyed() || !latest) return;
          DashboardPreferencesStore.getInstanceOrCreate<DashboardPreferencesStore>().upsertCard({
            ...latest,
            refreshEvery10Seconds: !latest.refreshEvery10Seconds,
          });
        },
        themes.get(sender),
      );
      floating.on("closed", () => {
        if (card.floating !== floating) return;
        card.floatingRefresh?.dispose();
        card.floatingRefresh = undefined;
        card.floatingSkeleton = undefined;
        card.floatingPreparation?.stop();
        card.floatingPreparation = undefined;
        floatingStyles.websiteStylesGeneration = (floatingStyles.websiteStylesGeneration ?? 0) + 1;
        card.floatingStyles = undefined;
        card.floating = undefined;
        if (owner.cards.get(id) === card) publishPinned(event.sender, owner);
      });
      const initial = begin();
      void contents.loadURL(configured.url).then(() => finishLoad?.(), initial.fail);
      floating.show();
    }
    publishPinned(event.sender, owner);
    return { pinned: [...owner.cards].filter(([, item]) => item.floating).map(([id]) => id) };
  };
  powerIpc.handle(DASHBOARD_VIEWS_PIN, (event, payload: unknown) => {
    if (!trusted(event)) return;
    return setPinned(event, payload);
  });
  powerIpc.handle(DASHBOARD_VIEWS_OPEN, async (event, payload: unknown) => {
    if (!trustedRenderer(event) || !payload || typeof payload !== "object" || !("id" in payload)) return;
    const configured = configuredCards().find((item) => item.id === payload.id);
    if (!configured) return;
    const cached = owners.get(event.sender)?.cards.get(configured.id);
    if (!cached || cached.url !== configured.url) {
      const bounds = { x: 0, y: 0, width: 1024, height: 768 };
      await syncViews(event, { cards: [{ id: configured.id, bounds, clip: bounds }] }, true);
    }
    if (!trustedRenderer(event)) return;
    const card = owners.get(event.sender)?.cards.get(configured.id);
    return setPinned(event, card?.floating ? { id: configured.id, focus: true } : { id: configured.id, pinned: true });
  });
  powerIpc.handle(clearChannel, (event) => {
    if (
      event.senderFrame === event.sender.mainFrame &&
      rendererUrl(event.senderFrame?.url ?? "") &&
      rendererUrl(event.sender.getURL())
    )
      hide(event.sender);
  });
  powerIpc.handle(reloadChannel, async (event, payload: unknown) => {
    if (
      !trusted(event) ||
      !payload ||
      typeof payload !== "object" ||
      !("id" in payload) ||
      typeof payload.id !== "string"
    )
      return;
    const owner = owners.get(event.sender);
    const card = owner?.cards.get(payload.id);
    const configured = sanitizeDashboardCards(
      DashboardPreferencesStore.getInstanceOrCreate<DashboardPreferencesStore>().cards,
    ).find((item) => item.id === payload.id);
    if (!card || !configured || card.view.webContents.isDestroyed()) return;
    const [, floatingFailed] = await Promise.all([
      reload(card, configured.url),
      card.floatingPreparation?.refresh() ?? Promise.resolve(false),
    ]);
    return { failed: card.failed || floatingFailed ? [payload.id] : [] };
  });
  return () => {
    setDashboardAiReader(undefined);
    stopSettingsReaction();
    powerIpc.removeHandler(DASHBOARD_VIEWS_PIN);
    powerIpc.removeHandler(DASHBOARD_VIEWS_OPEN);
    powerIpc.removeHandler(DASHBOARD_VIEWS_THEME);
    powerIpc.removeHandler(DASHBOARD_SITE_ICONS);
    powerIpc.removeHandler(syncChannel);
    powerIpc.removeHandler(clearChannel);
    powerIpc.removeHandler(reloadChannel);
    for (const sender of owners.keys()) clear(sender);
  };
}
