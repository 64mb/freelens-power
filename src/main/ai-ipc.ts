import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { Common, Main } from "@freelensapp/extensions";
import { BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { reaction } from "mobx";
import {
  AI_API_KEY_SET_CHANNEL,
  AI_API_KEY_STATUS_CHANNEL,
  AI_CHAT_CHANNEL,
  AI_PROGRESS_CHANNEL,
  AI_READ_ACTIVITY_CHANNEL,
  type AiChatRequest,
  validAiRequestId,
} from "../common/ai";
import { AI_CANCEL_CHANNEL } from "../common/ai-extras";
import { piModelEfforts, piSupportsServiceTier } from "../common/ai-models";
import { AiPreferencesStore } from "../common/store/ai-preferences-store";
import { aiFailureCode, runAiChat } from "./ai";
import { aiApiKeyStatus, setAiApiKey } from "./ai-api-key";
import { discoverAiResources } from "./ai-discovery";
import { PiAiResponseError } from "./ai-pi";
import { AiReadError, nativeReadError } from "./ai-read-errors";
import { aiReadPath } from "./ai-resources";
import { getDashboardAiAccess } from "./dashboard-ai";
import { powerIpc } from "./power-ipc";
import {
  acquirePowerLogStream,
  releasePowerLogStream,
  renewPowerLogStream,
  requestPowerLogPermit,
} from "./power-logs-budget";

// an editor can replace the file without changing the catalog ID, path or context name
function kubeConfigRevision(path: string): string | undefined {
  if (!path) return undefined;
  try {
    const { dev, ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
    return [dev, ino, size, mtimeNs, ctimeNs].join(":");
  } catch {
    return undefined;
  }
}

function trusted(event: IpcMainInvokeEvent): boolean {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || window.isDestroyed()) return false;
  try {
    const url = new URL(event.senderFrame?.url ?? "");
    return (
      url.protocol === "https:" &&
      (url.hostname === "renderer.freelens.app" || url.hostname.endsWith(".renderer.freelens.app"))
    );
  } catch {
    return false;
  }
}

export function startAiIpc(): () => void {
  const pending = new Map<number, AbortController>();
  const origins = new Map<number, { requestId?: string; frame: IpcMainInvokeEvent["senderFrame"]; url?: string }>();
  const abortAll = () => {
    for (const controller of pending.values()) controller.abort();
  };
  const stop = reaction(
    () => AiPreferencesStore.getInstanceOrCreate<AiPreferencesStore>().enabled,
    (enabled) => {
      if (!enabled) abortAll();
    },
  );
  powerIpc.handle(AI_CHAT_CHANNEL, async (event, request: AiChatRequest) => {
    const preferences = AiPreferencesStore.getInstanceOrCreate<AiPreferencesStore>();
    if (!trusted(event) || !preferences.enabled) throw new Error("AI assistant is disabled or unavailable");
    if (!request?.context || typeof request.context !== "object") throw new Error("Invalid AI request");
    if (request?.requestId !== undefined && !validAiRequestId(request.requestId))
      throw new Error("Invalid AI request identifier");
    const frame = event.senderFrame;
    if (!frame) throw new Error("AI sender unavailable");
    const frameUrl = frame.url;
    const host = new URL(frameUrl).hostname;
    if (host !== "renderer.freelens.app" && host !== `${request?.context?.clusterId}.renderer.freelens.app`)
      throw new Error("AI cluster context mismatch");
    if (pending.has(event.sender.id)) throw new Error("An AI request is already running");
    const controller = new AbortController();
    pending.set(event.sender.id, controller);
    origins.set(event.sender.id, { requestId: request.requestId, frame, url: frameUrl });
    const abort = () => controller.abort();
    event.sender.once("destroyed", abort);
    try {
      const response = await runAiChat(
        {
          ...request,
          provider: preferences.provider ?? "codex",
          apiWebSocket: true,
          apiServiceTier: preferences.codexApiServiceTier ?? "default",
          model:
            preferences.provider === "codex-api"
              ? preferences.codexApiModel
              : preferences.provider === "pi"
                ? preferences.piModel
                : preferences.provider === "claude"
                  ? preferences.claudeModel
                  : preferences.model,
          speed:
            preferences.provider === "codex-api"
              ? "default"
              : preferences.provider === "pi"
                ? piSupportsServiceTier(preferences.piModel)
                  ? (preferences.piSpeed ?? "default")
                  : "default"
                : preferences.provider === "claude"
                  ? preferences.claudeSpeed
                  : preferences.speed,
          reasoningEffort:
            preferences.provider === "codex-api"
              ? preferences.codexApiReasoningEffort
              : preferences.provider === "pi"
                ? piModelEfforts(preferences.piModel).includes(preferences.piReasoningEffort)
                  ? preferences.piReasoningEffort
                  : ""
                : preferences.provider === "claude"
                  ? preferences.claudeReasoningEffort
                  : preferences.reasoningEffort,
          systemPrompt: [preferences.systemPrompt, request?.context?.clusterId ? preferences.clusterPrompt : ""]
            .filter(Boolean)
            .join("\n\n"),
        },
        (id) => {
          const cluster = Main.Catalog.getClusterById(id);
          if (!cluster) throw new Error("Select a registered cluster first");
          const { contextName, kubeConfigPath } = cluster;
          const revision = kubeConfigRevision(kubeConfigPath);
          let stale = false;
          const assertCurrent = () => {
            const current = Main.Catalog.getClusterById(id);
            if (
              stale ||
              frame.detached ||
              !current ||
              current.contextName !== contextName ||
              current.kubeConfigPath !== kubeConfigPath ||
              (kubeConfigPath && (!revision || kubeConfigRevision(kubeConfigPath) !== revision))
            ) {
              stale = true;
              throw new AiReadError("CONTEXT_CHANGED");
            }
          };
          return {
            discover: async (signal) => {
              const api = Main.K8sApi.KubeJsonApi.forCluster.call(undefined, id);
              const resources = await discoverAiResources((path) => {
                assertCurrent();
                return api.get(path, undefined, { signal });
              }, signal);
              assertCurrent();
              return resources;
            },
            readLogs: async (query, signal) => {
              const streamId = randomUUID();
              const controller = new AbortController();
              const abort = () => controller.abort();
              signal?.addEventListener("abort", abort, { once: true });
              if (signal?.aborted) abort();
              const timeout = setTimeout(abort, 30000);
              let renewal: ReturnType<typeof setInterval> | undefined;
              try {
                await acquirePowerLogStream(id, streamId, false, controller.signal);
                renewal = setInterval(() => {
                  try {
                    renewPowerLogStream(id, streamId);
                  } catch {
                    abort();
                  }
                }, 10000);
                await requestPowerLogPermit(id, undefined, controller.signal);
                if (controller.signal.aborted) throw new Error("AI request canceled");
                assertCurrent();
                // the host exposes [forCluster] through a non-callable legacy proxy whose methods remain callable
                const response = await Main.K8sApi.KubeJsonApi.forCluster
                  .call(undefined, id)
                  .getResponse(query.path, { query: query.query }, { signal: controller.signal });
                if (!response.ok) {
                  await response.body?.cancel().catch(() => {});
                  throw nativeReadError({ code: response.status }, true);
                }
                if (!response.body) throw new Error("Log summary is unavailable");
                const reader = response.body.getReader();
                const chunks: Uint8Array[] = [];
                let bytes = 0;
                try {
                  while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    bytes += value.byteLength;
                    if (bytes > query.query.limitBytes) throw new Error("Log summary exceeds the safety limit");
                    chunks.push(value);
                  }
                } finally {
                  await reader.cancel().catch(() => {});
                }
                const text = Buffer.concat(chunks).toString("utf8");
                if (text.length) await requestPowerLogPermit(id, Buffer.byteLength(text), controller.signal);
                assertCurrent();
                return text;
              } finally {
                clearTimeout(timeout);
                clearInterval(renewal);
                signal?.removeEventListener("abort", abort);
                releasePowerLogStream(id, streamId);
              }
            },
            read: async (query, signal) => {
              if (controller.signal.aborted || signal?.aborted) throw new Error("AI request canceled");
              assertCurrent();
              if (query.resource) {
                const api = Main.K8sApi.KubeJsonApi.forCluster.call(undefined, id);
                const params = query.name
                  ? undefined
                  : {
                      query: {
                        limit: 200,
                        ...(query.labelSelector ? { labelSelector: query.labelSelector } : {}),
                        ...(query.fieldSelector ? { fieldSelector: query.fieldSelector } : {}),
                        ...(query.continue ? { continue: query.continue } : {}),
                      },
                    };
                const data = await api.get(aiReadPath(query), params, { signal: signal ?? controller.signal });
                assertCurrent();
                if (
                  !data ||
                  typeof data !== "object" ||
                  Array.isArray(data) ||
                  (!query.name && !Array.isArray((data as { items?: unknown }).items))
                )
                  throw new Error("Invalid Kubernetes response");
                return data;
              }
              const result = query.name
                ? await Main.K8s.getResource(id, { ...query, name: query.name })
                : { items: await Main.K8s.queryCluster(id, query) };
              assertCurrent();
              return result;
            },
          };
        },
        controller.signal,
        (activity) => {
          if (
            !request.requestId ||
            controller.signal.aborted ||
            pending.get(event.sender.id) !== controller ||
            !preferences.enabled ||
            !frame ||
            frame.detached ||
            frame.url !== frameUrl ||
            !trusted(event)
          )
            return;
          try {
            powerIpc.sendToFrame(frame, AI_READ_ACTIVITY_CHANNEL, { requestId: request.requestId, ...activity });
          } catch {
            controller.abort();
          }
        },
        (progress) => {
          if (
            !request.requestId ||
            controller.signal.aborted ||
            pending.get(event.sender.id) !== controller ||
            !preferences.enabled ||
            !frame ||
            frame.detached ||
            frame.url !== frameUrl ||
            !trusted(event)
          )
            return;
          try {
            powerIpc.sendToFrame(frame, AI_PROGRESS_CHANNEL, { ...progress, requestId: request.requestId });
          } catch {
            controller.abort();
          }
        },
        request.context?.clusterId || frame !== event.sender.mainFrame ? undefined : getDashboardAiAccess(event.sender),
      );
      controller.signal.throwIfAborted();
      return response;
    } catch (failure) {
      const code = aiFailureCode(failure);
      Common.logger.warn("[Freelens Power AI] request failed", {
        code,
        ...(failure instanceof PiAiResponseError ? { pi: failure.diagnostics } : {}),
      });
      throw new Error(`FREELENS_AI_${code}`);
    } finally {
      event.sender.removeListener("destroyed", abort);
      pending.delete(event.sender.id);
      origins.delete(event.sender.id);
    }
  });
  powerIpc.handle(AI_API_KEY_STATUS_CHANNEL, async (event) => {
    if (!trusted(event) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame)
      throw new Error("AI API key settings are unavailable");
    return aiApiKeyStatus();
  });
  powerIpc.handle(AI_API_KEY_SET_CHANNEL, async (event, key: unknown) => {
    if (!trusted(event) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame)
      throw new Error("AI API key settings are unavailable");
    try {
      return await setAiApiKey(key);
    } catch {
      throw new Error("Could not update the API key securely");
    }
  });
  powerIpc.handle(AI_CANCEL_CHANNEL, (event, requestId: unknown) => {
    if (!trusted(event) || !validAiRequestId(requestId)) return false;
    const origin = origins.get(event.sender.id);
    if (
      !origin ||
      origin.requestId !== requestId ||
      origin.frame !== event.senderFrame ||
      !origin.frame ||
      origin.frame.detached ||
      origin.frame.url !== origin.url
    )
      return false;
    pending.get(event.sender.id)?.abort();
    return true;
  });
  return () => {
    stop();
    abortAll();
    powerIpc.removeHandler(AI_API_KEY_STATUS_CHANNEL);
    powerIpc.removeHandler(AI_API_KEY_SET_CHANNEL);
    powerIpc.removeHandler(AI_CHAT_CHANNEL);
    powerIpc.removeHandler(AI_CANCEL_CHANNEL);
  };
}
