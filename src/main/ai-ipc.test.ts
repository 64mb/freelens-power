import { EventEmitter } from "node:events";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AI_API_KEY_SET_CHANNEL,
  AI_API_KEY_STATUS_CHANNEL,
  AI_CHAT_CHANNEL,
  AI_PROGRESS_CHANNEL,
  AI_READ_ACTIVITY_CHANNEL,
} from "../common/ai";
import { AI_CANCEL_CHANNEL } from "../common/ai-extras";
import { startAiIpc } from "./ai-ipc";

const mocks = vi.hoisted(() => {
  const text = vi.fn().mockResolvedValue("ERROR EXAMPLE_KEY=example-sensitive");
  const json = vi.fn(() => {
    throw new Error("Plain log text must not be parsed as JSON");
  });
  const getResponse = vi.fn().mockImplementation(async () => ({
    ok: true,
    text,
    json,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("ERROR EXAMPLE_KEY=example-sensitive"));
        controller.close();
      },
    }),
  }));
  const get = vi.fn().mockResolvedValue({ items: [] });
  const factory = vi.fn(() => ({ getResponse, get }));
  const forCluster = new Proxy(
    {},
    {
      get(_target, property) {
        const value = Reflect.get(factory, property);
        return typeof value === "function" ? value.bind(factory) : value;
      },
    },
  );
  return {
    get,
    permit: vi.fn().mockResolvedValue(undefined),
    text,
    json,
    getResponse,
    factory,
    forCluster,
    handle: vi.fn(),
    removeHandler: vi.fn(),
    runAiChat: vi.fn(),
    apiKeyStatus: vi.fn(),
    setApiKey: vi.fn(),
    getClusterById: vi.fn(() => ({ id: "example-cluster" })),
    stopReaction: vi.fn(),
    onEnabledChange: undefined as undefined | ((enabled: boolean) => void),
    preferences: {
      enabled: true,
      provider: "codex",
      codexApiModel: "gpt-6.1-sol",
      codexApiReasoningEffort: "high",
      piModel: "example/glm-5-3",
      piReasoningEffort: "high",
      claudeModel: "sonnet",
      claudeReasoningEffort: "max",
      claudeSpeed: "fast",
      model: "example-model",
      speed: "default",
      reasoningEffort: "low",
      systemPrompt: "",
      clusterPrompt: "",
    },
  };
});

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
  ipcMain: { handle: mocks.handle, removeHandler: mocks.removeHandler },
}));
vi.mock("mobx", () => ({
  reaction: (_read: unknown, onChange: (enabled: boolean) => void) => {
    mocks.onEnabledChange = onChange;
    return mocks.stopReaction;
  },
}));
vi.mock("@freelensapp/extensions", () => ({
  Common: { logger: { warn: vi.fn() } },
  Main: {
    Catalog: { getClusterById: mocks.getClusterById },
    K8sApi: { KubeJsonApi: { forCluster: mocks.forCluster } },
  },
}));
vi.mock("../common/store/ai-preferences-store", () => ({
  AiPreferencesStore: { getInstanceOrCreate: () => mocks.preferences },
}));
vi.mock("./ai-api-key", () => ({ aiApiKeyStatus: mocks.apiKeyStatus, setAiApiKey: mocks.setApiKey }));
vi.mock("./ai", () => ({ runAiChat: mocks.runAiChat, aiFailureCode: () => "UNAVAILABLE" }));
vi.mock("./power-logs-budget", () => ({
  requestPowerLogPermit: mocks.permit,
  acquirePowerLogStream: vi.fn().mockResolvedValue(undefined),
  releasePowerLogStream: vi.fn(),
  renewPowerLogStream: vi.fn(),
}));

describe("AI IPC native logs compatibility", () => {
  it("does not start a log request if its sender is destroyed while acquiring a stream lease", async () => {
    vi.clearAllMocks();
    const sender = Object.assign(new EventEmitter(), { id: 73 });
    mocks.runAiChat.mockImplementation(async (_request, resolveCluster, signal) => {
      const read = resolveCluster("example-cluster").readLogs(
        {
          path: "/api/v1/namespaces/default/pods/example-pod/log",
          query: { tailLines: 100, limitBytes: 65536, follow: false, timestamps: false },
        },
        signal,
      );
      sender.emit("destroyed");
      await expect(read).rejects.toThrow("canceled");
      return { text: "Canceled" };
    });
    const stop = startAiIpc();
    try {
      const handler = mocks.handle.mock.calls[0][1];
      await expect(
        handler(
          { sender, senderFrame: { url: "https://renderer.freelens.app/" } },
          { messages: [{ role: "user", text: "Inspect counters" }], context: { clusterId: "example-cluster" } },
        ),
      ).rejects.toThrow("FREELENS_AI_");
      expect(mocks.getResponse).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });
  it("invokes the non-callable host factory through call and reads response text in the selected cluster", async () => {
    vi.clearAllMocks();
    const query = {
      path: "/api/v1/namespaces/default/pods/example-pod/log",
      query: { tailLines: 100, limitBytes: 65536, follow: false, timestamps: false },
    };
    mocks.runAiChat.mockImplementation(async (_request, resolveCluster, signal) => {
      const connection = resolveCluster("example-cluster");
      const text = await connection.readLogs(query, signal);
      expect(text).toBe("ERROR EXAMPLE_KEY=example-sensitive");
      return { text: "One error", reads: [{ method: "logs", status: "ok" }] };
    });
    const stop = startAiIpc();
    try {
      expect(typeof mocks.forCluster).toBe("object");
      const [channel, handler] = mocks.handle.mock.calls[0];
      expect(channel).toBe(AI_CHAT_CHANNEL);
      const sender = Object.assign(new EventEmitter(), { id: 1 });
      const response = await handler(
        { sender, senderFrame: { url: "https://renderer.freelens.app/" } },
        {
          messages: [{ role: "user", text: "Inspect log counters" }],
          context: { clusterId: "example-cluster" },
        },
      );
      expect(mocks.getClusterById).toHaveBeenCalledWith("example-cluster");
      expect(mocks.factory).toHaveBeenCalledExactlyOnceWith("example-cluster");
      expect(mocks.getResponse).toHaveBeenCalledExactlyOnceWith(
        query.path,
        { query: query.query },
        { signal: expect.any(AbortSignal) },
      );
      expect(mocks.text).not.toHaveBeenCalled();
      expect(mocks.permit).toHaveBeenNthCalledWith(1, "example-cluster", undefined, expect.any(AbortSignal));
      expect(mocks.permit).toHaveBeenNthCalledWith(
        2,
        "example-cluster",
        Buffer.byteLength("ERROR EXAMPLE_KEY=example-sensitive"),
        expect.any(AbortSignal),
      );
      expect(mocks.json).not.toHaveBeenCalled();
      expect(response).toEqual({ text: "One error", reads: [{ method: "logs", status: "ok" }] });
      expect(JSON.stringify(response)).not.toContain("example-sensitive");
      expect(sender.listenerCount("destroyed")).toBe(0);
    } finally {
      stop();
    }
    expect(mocks.removeHandler).toHaveBeenCalledWith(AI_CHAT_CHANNEL);
    expect(mocks.removeHandler).toHaveBeenCalledWith(AI_CANCEL_CHANNEL);
  });
  it("sends request-scoped activity only to the originating frame and stops stale events", async () => {
    vi.clearAllMocks();
    const rootSend = vi.fn();
    const frameSend = vi.fn();
    const frame = { url: "https://renderer.freelens.app/", detached: false, send: frameSend };
    let progress: (event: { method: string; status: string }) => void = () => {};
    mocks.runAiChat.mockImplementation(async (_request, _resolve, _signal, onActivity) => {
      progress = onActivity;
      onActivity({ method: "pods", status: "reading" });
      frame.detached = true;
      onActivity({ method: "pods", status: "ok" });
      return { text: "Done" };
    });
    const stop = startAiIpc();
    try {
      const handler = mocks.handle.mock.calls[0][1];
      const sender = Object.assign(new EventEmitter(), { id: 3, send: rootSend });
      await handler({ sender, senderFrame: frame }, { requestId: "example-request", messages: [], context: {} });
      frame.detached = false;
      progress({ method: "logs", status: "reading" });
      expect(frameSend).toHaveBeenCalledExactlyOnceWith(AI_READ_ACTIVITY_CHANNEL, {
        requestId: "example-request",
        method: "pods",
        status: "reading",
      });
      expect(rootSend).not.toHaveBeenCalled();
      await expect(
        handler({ sender, senderFrame: frame }, { requestId: "invalid request", messages: [], context: {} }),
      ).rejects.toThrow("identifier");
      expect(mocks.runAiChat).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });

  it("reads irregular discovered plurals through the pinned native GET API", async () => {
    vi.clearAllMocks();
    mocks.runAiChat.mockImplementation(async (_request, resolveCluster) => {
      const connection = resolveCluster("example-cluster");
      await connection.read({
        apiVersion: "example.com/v1",
        kind: "Widget",
        resource: "widgetrecords",
        namespace: "default",
      });
      return { text: "Done" };
    });
    const stop = startAiIpc();
    try {
      const handler = mocks.handle.mock.calls[0][1];
      await handler(
        {
          sender: Object.assign(new EventEmitter(), { id: 4 }),
          senderFrame: { url: "https://renderer.freelens.app/" },
        },
        { messages: [], context: { clusterId: "example-cluster" } },
      );
      expect(mocks.factory).toHaveBeenCalledExactlyOnceWith("example-cluster");
      expect(mocks.get).toHaveBeenCalledExactlyOnceWith(
        "/apis/example.com/v1/namespaces/default/widgetrecords",
        { query: { limit: 200 } },
        { signal: expect.any(AbortSignal) },
      );
    } finally {
      stop();
    }
  });

  it("aborts an active request and rejects new requests when AI is disabled", async () => {
    vi.clearAllMocks();
    mocks.preferences.enabled = true;
    mocks.runAiChat.mockImplementation(
      (_request, _resolveCluster, signal: AbortSignal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(new Error("canceled")), { once: true }),
        ),
    );
    const stop = startAiIpc();
    try {
      const handler = mocks.handle.mock.calls[0][1];
      const event = {
        sender: Object.assign(new EventEmitter(), { id: 2 }),
        senderFrame: { url: "https://renderer.freelens.app/" },
      };
      const request = { context: { clusterId: "example-cluster" }, messages: [] };
      const pending = handler(event, request);
      const rejected = expect(pending).rejects.toThrow("FREELENS_AI_");
      mocks.preferences.enabled = false;
      mocks.onEnabledChange?.(false);
      await rejected;
      await expect(handler(event, request)).rejects.toThrow("disabled or unavailable");
      expect(mocks.runAiChat).toHaveBeenCalledOnce();
      expect(event.sender.listenerCount("destroyed")).toBe(0);
    } finally {
      stop();
      mocks.preferences.enabled = true;
    }
  });
});

it("uses the persisted provider and its settings instead of forged renderer settings", async () => {
  mocks.handle.mockClear();
  mocks.runAiChat.mockReset().mockResolvedValue({ text: "Ready" });
  const stop = startAiIpc();
  try {
    const handler = mocks.handle.mock.calls[0][1];
    const send = (id: number, forged: { provider: string; speed: string }) =>
      handler(
        { sender: Object.assign(new EventEmitter(), { id }), senderFrame: { url: "https://renderer.freelens.app/" } },
        { ...forged, model: "forged", reasoningEffort: "xhigh", messages: [], context: {} },
      );
    await send(10, { provider: "claude", speed: "fast" });
    mocks.preferences.provider = "claude";
    await send(11, { provider: "codex", speed: "default" });
    expect(mocks.runAiChat.mock.calls[0][0]).toMatchObject({
      provider: "codex",
      model: "example-model",
      reasoningEffort: "low",
      speed: "default",
    });
    expect(mocks.runAiChat.mock.calls[1][0]).toMatchObject({
      provider: "claude",
      model: "sonnet",
      reasoningEffort: "max",
      speed: "fast",
    });
    mocks.preferences.provider = "pi";
    await send(12, { provider: "codex", speed: "fast" });
    expect(mocks.runAiChat.mock.calls[2][0]).toMatchObject({
      provider: "pi",
      model: "example/glm-5-3",
      reasoningEffort: "high",
      speed: "default",
    });
  } finally {
    stop();
    mocks.preferences.provider = "codex";
  }
});

it("cancels only the matching request from its originating sender and frame and rejects late replies", async () => {
  vi.clearAllMocks();
  let finish!: (value: unknown) => void;
  let signal!: AbortSignal;
  mocks.runAiChat.mockImplementation((_request, _resolve, value) => {
    signal = value;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const stop = startAiIpc();
  try {
    const chat = mocks.handle.mock.calls.find(([channel]) => channel === AI_CHAT_CHANNEL)![1];
    const cancel = mocks.handle.mock.calls.find(([channel]) => channel === AI_CANCEL_CHANNEL)![1];
    const event = {
      sender: Object.assign(new EventEmitter(), { id: 40 }),
      senderFrame: { url: "https://renderer.freelens.app/" },
    };
    const pending = chat(event, { requestId: "active-request", messages: [], context: {} });
    const rejected = expect(pending).rejects.toThrow("FREELENS_AI_");
    expect(cancel({ ...event, sender: Object.assign(new EventEmitter(), { id: 41 }) }, "active-request")).toBe(false);
    expect(cancel({ ...event, senderFrame: { ...event.senderFrame } }, "active-request")).toBe(false);
    expect(cancel(event, "old-request")).toBe(false);
    expect(signal.aborted).toBe(false);
    expect(cancel(event, "active-request")).toBe(true);
    expect(signal.aborted).toBe(true);
    finish({ text: "Late answer" });
    await rejected;
    expect(cancel(event, "active-request")).toBe(false);
  } finally {
    stop();
  }
});

it("routes progress only to the active originating frame and forwards read cancellation", async () => {
  vi.clearAllMocks();
  const frame = { url: "https://renderer.freelens.app/", detached: false, send: vi.fn() };
  const event = { sender: Object.assign(new EventEmitter(), { id: 84 }), senderFrame: frame };
  let emit!: (value: unknown) => void;
  let finish!: (value: unknown) => void;
  mocks.runAiChat.mockImplementation(async (_request, resolve, _signal, _activity, progress) => {
    emit = progress;
    const readController = new AbortController();
    await resolve("example-cluster").read(
      { apiVersion: "v1", kind: "Pod", resource: "pods", namespace: "default" },
      readController.signal,
    );
    expect(mocks.get).toHaveBeenCalledWith(
      "/api/v1/namespaces/default/pods",
      { query: { limit: 200 } },
      {
        signal: readController.signal,
      },
    );
    progress({ phase: "model", elapsedMs: 0, round: 0 });
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const stop = startAiIpc();
  try {
    const chat = mocks.handle.mock.calls.find(([channel]) => channel === AI_CHAT_CHANNEL)![1];
    const cancel = mocks.handle.mock.calls.find(([channel]) => channel === AI_CANCEL_CHANNEL)![1];
    const pending = chat(event, { requestId: "progress-request", messages: [], context: {} });
    const rejected = expect(pending).rejects.toThrow("FREELENS_AI_");
    await vi.waitFor(() =>
      expect(frame.send).toHaveBeenCalledWith(AI_PROGRESS_CHANNEL, {
        requestId: "progress-request",
        phase: "model",
        elapsedMs: 0,
        round: 0,
      }),
    );
    frame.detached = true;
    emit({ phase: "answer", elapsedMs: 10, round: 0, text: "Hidden" });
    expect(frame.send).toHaveBeenCalledTimes(1);
    frame.detached = false;
    expect(cancel(event, "progress-request")).toBe(true);
    emit({ phase: "answer", elapsedMs: 20, round: 0, text: "Late" });
    expect(frame.send).toHaveBeenCalledTimes(1);
    finish({ text: "Late" });
    await rejected;
  } finally {
    stop();
  }
});

it("limits API key status and updates to trusted main frames and never returns submitted credentials", async () => {
  vi.clearAllMocks();
  mocks.apiKeyStatus.mockResolvedValue({ configured: false, available: true });
  mocks.setApiKey.mockResolvedValue({ configured: true, available: true });
  const stop = startAiIpc();
  try {
    const status = mocks.handle.mock.calls.find(([channel]) => channel === AI_API_KEY_STATUS_CHANNEL)![1];
    const set = mocks.handle.mock.calls.find(([channel]) => channel === AI_API_KEY_SET_CHANNEL)![1];
    const frame = { url: "https://renderer.freelens.app/" };
    const event = { sender: { mainFrame: frame }, senderFrame: frame };
    await expect(status(event)).resolves.toEqual({ configured: false, available: true });
    await expect(set(event, "sk-example-key-not-real-123456789")).resolves.toEqual({
      configured: true,
      available: true,
    });
    expect(mocks.setApiKey).toHaveBeenCalledWith("sk-example-key-not-real-123456789");
    await expect(set({ ...event, senderFrame: { ...frame } }, "blocked")).rejects.toThrow("unavailable");
    const untrustedFrame = { url: "https://example.invalid/" };
    await expect(status({ sender: { mainFrame: untrustedFrame }, senderFrame: untrustedFrame })).rejects.toThrow(
      "unavailable",
    );
    expect(mocks.setApiKey).toHaveBeenCalledOnce();
    mocks.setApiKey.mockRejectedValueOnce(new Error("private secret content"));
    await expect(set(event, "invalid")).rejects.toThrow("Could not update the API key securely");
  } finally {
    stop();
  }
  expect(mocks.removeHandler).toHaveBeenCalledWith(AI_API_KEY_STATUS_CHANNEL);
  expect(mocks.removeHandler).toHaveBeenCalledWith(AI_API_KEY_SET_CHANNEL);
});

it("uses only saved API model/provider preferences instead of renderer overrides", async () => {
  vi.clearAllMocks();
  mocks.preferences.provider = "codex-api";
  mocks.preferences.enabled = true;
  mocks.runAiChat.mockResolvedValue({ text: "Ready", provider: "codex-api" });
  const stop = startAiIpc();
  try {
    const chat = mocks.handle.mock.calls.find(([channel]) => channel === AI_CHAT_CHANNEL)![1];
    const event = {
      sender: Object.assign(new EventEmitter(), { id: 112 }),
      senderFrame: { url: "https://renderer.freelens.app/" },
    };
    await chat(event, {
      provider: "codex",
      model: "renderer-model",
      speed: "fast",
      reasoningEffort: "ultra",
      messages: [],
      context: {},
    });
    expect(mocks.runAiChat.mock.calls[0][0]).toMatchObject({
      provider: "codex-api",
      model: "gpt-6.1-sol",
      speed: "default",
      reasoningEffort: "high",
    });
  } finally {
    stop();
    mocks.preferences.provider = "codex";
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

it("aborts the AI request visibly when its originating event queue cannot accept progress", async () => {
  vi.clearAllMocks();
  mocks.preferences.enabled = true;
  const frame = {
    url: "https://renderer.freelens.app/",
    detached: false,
    send: vi.fn(() => {
      throw new Error("event queue full");
    }),
  };
  mocks.runAiChat.mockImplementation(async (_request, _resolve, signal, _activity, progress) => {
    progress({ phase: "answer", elapsedMs: 1, round: 0, text: "partial answer" });
    expect(signal.aborted).toBe(true);
    return { text: "final answer must not report success after delivery failed" };
  });
  const stop = startAiIpc();
  try {
    const chat = mocks.handle.mock.calls.find(([channel]) => channel === AI_CHAT_CHANNEL)![1];
    await expect(
      chat(
        { sender: Object.assign(new EventEmitter(), { id: 219 }), senderFrame: frame },
        {
          requestId: "bounded-events",
          messages: [],
          context: {},
        },
      ),
    ).rejects.toThrow("FREELENS_AI_");
  } finally {
    stop();
  }
});

it("rejects malformed calls without leaving an occupied slot and drops reads across changed contexts", async () => {
  vi.clearAllMocks();
  mocks.preferences.enabled = true;
  const cluster = { id: "example-cluster", contextName: "before", kubeConfigPath: import.meta.filename };
  mocks.getClusterById.mockReturnValue(cluster);
  mocks.get.mockImplementationOnce(async () => {
    cluster.contextName = "after";
    return { items: [] };
  });
  mocks.runAiChat.mockImplementationOnce(async (_request, resolve) => {
    const connection = resolve(cluster.id);
    await expect(connection.read({ kind: "Pod", resource: "pods", apiVersion: "v1" })).rejects.toThrow(
      "CONTEXT_CHANGED",
    );
    cluster.contextName = "before";
    await expect(
      connection.readLogs({ path: "/api/v1/namespaces/default/pods/example/log", query: {} }),
    ).rejects.toThrow("CONTEXT_CHANGED");
    await expect(connection.discover()).rejects.toThrow("CONTEXT_CHANGED");
    return { text: "Changed" };
  });
  const stop = startAiIpc();
  try {
    const chat = mocks.handle.mock.calls.find(([channel]) => channel === AI_CHAT_CHANNEL)![1];
    const event = {
      sender: Object.assign(new EventEmitter(), { id: 177 }),
      senderFrame: { url: "https://example-cluster.renderer.freelens.app/" },
    };
    await expect(chat(event, null)).rejects.toThrow("Invalid AI request");
    await expect(chat(event, { messages: [], context: { clusterId: cluster.id } })).resolves.toEqual({
      text: "Changed",
    });
    expect(mocks.get).toHaveBeenCalledOnce();
    expect(mocks.getResponse).not.toHaveBeenCalled();
  } finally {
    mocks.getClusterById.mockReturnValue({ id: cluster.id });
    stop();
  }
});

it.each(["replace", "edit", "remove"])("rejects log reads after a kubeconfig %s at the same path", async (change) => {
  vi.clearAllMocks();
  mocks.preferences.enabled = true;
  const directory = mkdtempSync(join(tmpdir(), "ai-config-"));
  const kubeConfigPath = join(directory, "config");
  const cluster = { id: "example-cluster", contextName: "example", kubeConfigPath };
  mocks.getClusterById.mockReturnValue(cluster);
  mocks.runAiChat.mockImplementationOnce(async (_request, resolve) => {
    const connection = resolve(cluster.id);
    await connection.read({ kind: "Pod", resource: "pods", apiVersion: "v1" });
    if (change === "replace") {
      const replacement = join(directory, "replacement");
      writeFileSync(replacement, "cluster-b");
      renameSync(replacement, kubeConfigPath);
    } else if (change === "edit") writeFileSync(kubeConfigPath, "another-cluster");
    else rmSync(kubeConfigPath);
    await expect(
      connection.readLogs({ path: "/api/v1/namespaces/default/pods/example/log", query: { previous: true } }),
    ).rejects.toThrow("CONTEXT_CHANGED");
    return { text: "Changed" };
  });
  const stop = startAiIpc();
  try {
    writeFileSync(kubeConfigPath, "cluster-a");
    const chat = mocks.handle.mock.calls.find(([channel]) => channel === AI_CHAT_CHANNEL)![1];
    await chat(
      {
        sender: Object.assign(new EventEmitter(), { id: 178 }),
        senderFrame: { url: "https://example-cluster.renderer.freelens.app/" },
      },
      { messages: [], context: { clusterId: cluster.id } },
    );
    expect(mocks.get).toHaveBeenCalledOnce();
    expect(mocks.getResponse).not.toHaveBeenCalled();
  } finally {
    mocks.getClusterById.mockReturnValue({ id: cluster.id });
    stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("binds reads to the originating cluster frame and forwards workspace without system overrides", async () => {
  vi.clearAllMocks();
  mocks.preferences.enabled = true;
  mocks.runAiChat.mockResolvedValue({ text: "Done" });
  const stop = startAiIpc();
  try {
    const chat = mocks.handle.mock.calls.find(([channel]) => channel === AI_CHAT_CHANNEL)![1];
    const event = {
      sender: Object.assign(new EventEmitter(), { id: 175 }),
      senderFrame: { url: "https://example-cluster.renderer.freelens.app/power-logs" },
    };
    const request = {
      messages: [],
      context: { clusterId: "example-cluster" },
      workspace: "power-logs",
      systemPrompt: "untrusted override",
    };
    await expect(chat(event, { ...request, context: { clusterId: "other" } })).rejects.toThrow("mismatch");
    expect(mocks.runAiChat).not.toHaveBeenCalled();
    await chat(event, request);
    const forwarded = mocks.runAiChat.mock.calls[0][0];
    expect(forwarded.workspace).toBe("power-logs");
    expect(forwarded.systemPrompt).not.toContain("untrusted override");
  } finally {
    stop();
  }
});

it("passes selectors as list parameters and cancels rejected log bodies", async () => {
  vi.clearAllMocks();
  mocks.preferences.enabled = true;
  const cancel = vi.fn().mockResolvedValue(undefined);
  mocks.getResponse.mockResolvedValueOnce({ ok: false, status: 403, body: { cancel } });
  mocks.runAiChat.mockImplementationOnce(async (_request, resolve) => {
    const connection = resolve("example-cluster");
    await connection.read({
      kind: "Event",
      apiVersion: "v1",
      resource: "events",
      namespace: "default",
      fieldSelector: "involvedObject.name=web",
      continue: "cursor",
    });
    mocks.get.mockResolvedValueOnce(null).mockResolvedValueOnce({});
    const pods = { kind: "Pod", apiVersion: "v1", resource: "pods", namespace: "default" };
    await expect(connection.read({ ...pods, name: "example" })).rejects.toThrow("Invalid Kubernetes response");
    await expect(connection.read(pods)).rejects.toThrow("Invalid Kubernetes response");
    await expect(
      connection.readLogs({
        path: "/api/v1/namespaces/default/pods/web/log",
        query: { container: "worker", previous: true },
      }),
    ).rejects.toThrow("FORBIDDEN");
    return { text: "Done" };
  });
  const stop = startAiIpc();
  try {
    const chat = mocks.handle.mock.calls.find(([channel]) => channel === AI_CHAT_CHANNEL)![1];
    await chat(
      {
        sender: Object.assign(new EventEmitter(), { id: 176 }),
        senderFrame: { url: "https://renderer.freelens.app/" },
      },
      { messages: [], context: { clusterId: "example-cluster" } },
    );
    expect(mocks.get).toHaveBeenCalledWith(
      "/api/v1/namespaces/default/events",
      { query: { limit: 200, fieldSelector: "involvedObject.name=web", continue: "cursor" } },
      { signal: expect.any(AbortSignal) },
    );
    expect(cancel).toHaveBeenCalledOnce();
  } finally {
    stop();
  }
});
