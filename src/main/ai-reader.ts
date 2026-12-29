import { normalizeUnsupportedResource } from "../common/ai-unsupported-resources";
import { runAiDiagnostics } from "./ai-diagnostics";
import { aiLogQuery, summarizeAiLogs } from "./ai-logs";
import { AiReadError, nativeReadError } from "./ai-read-errors";
import { validReadTool } from "./ai-read-tools";
import { collectAiReferences } from "./ai-references";
import {
  type AiClusterConnection,
  type AiDiscoveredResource,
  type AiReadQuery,
  type AiReadRequest,
  AiUnsupportedResourceError,
  aiReadQuery,
  summarizeAiResource,
} from "./ai-resources";

import type { AiReadActivity, AiReadActivityEvent } from "../common/ai";
import type { AiResourceReference } from "../common/ai-extras";
import type { DashboardAiAccess } from "../common/dashboard-ai";

export const MAX_AI_READ_ROUNDS = 6;

function readResource(
  connection: AiClusterConnection,
  request: AiReadRequest,
  query: AiReadQuery | undefined,
  signal?: AbortSignal,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("AI request cancelled"));
      return;
    }
    const controller = new AbortController();
    const abort = () => {
      controller.abort();
      finish(new Error("AI request cancelled"));
    };
    const timer = setTimeout(() => {
      controller.abort();
      finish(new AiReadError("TIMEOUT"));
    }, 20_000);
    let settled = false;
    function finish(error?: Error, value?: unknown) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(value);
    }
    signal?.addEventListener("abort", abort, { once: true });
    Promise.resolve()
      .then(() => {
        signal?.throwIfAborted();
        if (request.method === "logs") {
          if (!connection.readLogs) throw new Error("Log summaries are unavailable");
          return connection.readLogs(aiLogQuery(request), controller.signal);
        }
        if (request.method === "resources" && request.resource === "discovery") {
          if (!connection.discover) throw new AiUnsupportedResourceError("discoveryUnavailable");
          return connection.discover(controller.signal);
        }
        if (!query) throw new AiReadError("INVALID_QUERY");
        return connection.read(query, controller.signal);
      })
      .then(
        (value) => finish(undefined, value),
        (error) => finish(nativeReadError(error, request.method === "logs")),
      );
  });
}

type PodIdentity = { name: string; namespace: string; uid?: string; requiresContainer: boolean };
type Evidence = { result: unknown; data?: unknown; cached?: boolean };

function withPodReferences(
  data: unknown,
  summary: unknown,
  refs: Map<string, PodIdentity>,
  expectedKind: string,
  indexByPod: Map<string, string>,
): unknown {
  if (!data || typeof data !== "object" || !summary || typeof summary !== "object") return summary;
  const raw = data as Record<string, unknown>;
  const safe = summary as Record<string, unknown>;
  if (Array.isArray(raw.items) && Array.isArray(safe.items)) {
    safe.items.forEach((item, index) =>
      withPodReferences((raw.items as unknown[])[index], item, refs, expectedKind, indexByPod),
    );
    return summary;
  }
  if (
    expectedKind !== "Pod" ||
    (raw.kind !== undefined && raw.kind !== "Pod") ||
    !raw.metadata ||
    typeof raw.metadata !== "object"
  )
    return summary;
  const metadata = raw.metadata as Record<string, unknown>;
  const { name, namespace } = metadata;
  if (
    typeof name !== "string" ||
    typeof namespace !== "string" ||
    !/^[a-z0-9][a-z0-9.-]{0,252}$/.test(name) ||
    !/^[a-z0-9][a-z0-9.-]{0,252}$/.test(namespace)
  )
    return summary;
  const uid = typeof metadata.uid === "string" && metadata.uid ? metadata.uid : undefined;
  const key = `${namespace}/${name}`;
  let ref = indexByPod.get(key);
  if (ref && refs.get(ref)?.uid !== uid) ref = undefined;
  if (!ref && refs.size < 200 * MAX_AI_READ_ROUNDS) {
    ref = `pod-${refs.size + 1}`;
    const containers = (raw.spec as { containers?: unknown })?.containers;
    refs.set(ref, { name, namespace, uid, requiresContainer: Array.isArray(containers) && containers.length > 1 });
    indexByPod.set(key, ref);
  }
  if (ref) safe.ref = ref;
  return summary;
}

// the log endpoint only accepts a name, so verify the pod before returning log lines to the model
async function verifyLogSource(
  connection: AiClusterConnection,
  tool: AiReadRequest,
  expectedUid: string,
  signal?: AbortSignal,
) {
  const pod: AiReadRequest = { method: "pods", namespace: tool.namespace, name: tool.name };
  let current: unknown;
  try {
    current = await readResource(connection, pod, aiReadQuery(pod), signal);
  } catch (error) {
    // a namespace reader may have [list] and [pods/log] without [get] on pods
    if (!(error instanceof AiReadError) || error.code !== "FORBIDDEN") throw error;
    const list: AiReadRequest = {
      method: "pods",
      namespace: tool.namespace,
      fieldSelector: `metadata.name=${tool.name}`,
    };
    const response = await readResource(connection, list, aiReadQuery(list), signal);
    current = (response as { items?: unknown[] })?.items?.[0];
  }
  const metadata = (current as { metadata?: Partial<PodIdentity> })?.metadata;
  if (metadata?.uid !== expectedUid || metadata.name !== tool.name || metadata.namespace !== tool.namespace)
    throw new AiReadError("POD_CHANGED");
}

// isolate cached evidence, pod references and pagination handles to a single question
export function createAiReader(
  connection: AiClusterConnection | undefined,
  dashboard: DashboardAiAccess | undefined,
  signal: AbortSignal | undefined,
  onActivity: ((activity: Omit<AiReadActivityEvent, "requestId">) => void) | undefined,
  onReading: () => void,
) {
  const reads: AiReadActivity[] = [];
  const references: AiResourceReference[] = [];
  let catalog: AiDiscoveredResource[] = [];
  const emit = (activity: Omit<AiReadActivityEvent, "requestId">) => {
    if (signal?.aborted) return;
    try {
      onActivity?.(activity);
    } catch {
      /* progress observers cannot interrupt the request */
    }
  };
  const podReferences = new Map<string, PodIdentity>();
  const indexByPod = new Map<string, string>();
  let sequence = 0;
  const pages = new Map<string, { scope: string; token: string }>();
  const cachedReads = new Map<string, Promise<Evidence>>();
  let attempts = 0;
  const runRead = async (requested: AiReadRequest, expectedUid?: string): Promise<Evidence> => {
    signal?.throwIfAborted();
    const method =
      requested.method === "diagnose" ? "pods" : requested.method === "compare" ? "resources" : requested.method;
    const start = performance.now();
    const details: Omit<AiReadActivity, "status"> = { method, readId: String(++sequence) };
    let reading = false;
    const begin = () => {
      reading = true;
      emit({ ...details, status: "reading" });
    };
    const finish = (status: AiReadActivity["status"]) => {
      const activity = { ...details, status, durationMs: Math.round(performance.now() - start) };
      reads.push(activity);
      emit(activity);
    };
    const failed = (error: unknown): Evidence => {
      signal?.throwIfAborted();
      const failure = error instanceof AiReadError ? error : new AiReadError("READ_UNAVAILABLE");
      if (failure instanceof AiUnsupportedResourceError) {
        details.unsupportedResource = normalizeUnsupportedResource({
          issue: failure.issue,
          method,
          resource: method === "resources" ? requested.resource : method,
          apiVersion: requested.apiVersion,
          kind: requested.kind,
        });
      }
      if (["pods", "nodes", "resources", "logs", "dashboard"].includes(method)) {
        if (!reading) begin();
        if (failure.code !== "READ_UNAVAILABLE") details.reason = failure.code;
        finish("unavailable");
      }
      return {
        result: {
          error: failure.message,
          ...(details.unsupportedResource ? { unsupportedResource: details.unsupportedResource } : {}),
        },
      };
    };
    const collect = async (key: string, load: () => Promise<Evidence>): Promise<Evidence> => {
      const existing = cachedReads.get(key);
      if (existing) return { ...(await existing), cached: true };
      if (attempts >= MAX_AI_READ_ROUNDS) return { result: { error: "READ_LIMIT: no remaining read budget" } };
      attempts++;
      begin();
      onReading();
      const pending = load().then((evidence) => {
        signal?.throwIfAborted();
        finish("ok");
        return evidence;
      }, failed);
      cachedReads.set(key, pending);
      return pending;
    };
    try {
      if (!validReadTool(requested)) throw new AiReadError("INVALID_QUERY");
      if (requested.method === "dashboard") {
        const widget = requested.name;
        if (
          !dashboard ||
          !widget ||
          !dashboard.widgets.some((entry) => entry.id === widget) ||
          Object.entries(requested).some(([key, value]) => key !== "method" && key !== "name" && value != null)
        )
          throw new Error("Invalid dashboard widget request");
        return collect(JSON.stringify(["dashboard", widget]), async () => {
          signal?.throwIfAborted();
          return { result: await dashboard.read(widget, signal) };
        });
      }
      if (!connection) throw new AiReadError("NO_CLUSTER");
      let tool = requested;
      if (tool.ref != null) {
        if (tool.method !== "logs" && tool.method !== "diagnose") throw new AiReadError("INVALID_QUERY");
        const identity = podReferences.get(tool.ref);
        if (!identity) throw new AiReadError("UNKNOWN_POD_REF");
        tool = { ...tool, name: identity.name, namespace: identity.namespace };
        expectedUid = identity.uid;
      }
      const knownPod = podReferences.get(tool.ref ?? indexByPod.get(`${tool.namespace}/${tool.name}`) ?? "");
      if (tool.method === "diagnose" || tool.method === "logs") expectedUid ??= knownPod?.uid;
      if (tool.method === "diagnose" || tool.method === "compare") {
        const result = await runAiDiagnostics(tool, (leaf, uid) =>
          runRead(leaf, leaf.method === "pods" && leaf.name ? expectedUid : uid),
        );
        return { result };
      }
      const discovery = tool.method === "resources" && tool.resource === "discovery";
      if (tool.method !== "logs" && (tool.container != null || tool.previous === true || tool.sinceSeconds != null))
        throw new AiReadError("INVALID_QUERY");
      const query = tool.method === "logs" || discovery ? undefined : aiReadQuery(tool, catalog);
      const scope = JSON.stringify(query);
      if (tool.page != null) {
        const page = pages.get(tool.page);
        if (!query || !page || page.scope !== scope) throw new AiReadError("INVALID_PAGE");
        query.continue = page.token;
      }
      const logs = tool.method === "logs" ? aiLogQuery(tool) : undefined;
      if (logs) {
        Object.assign(details, {
          namespace: tool.namespace,
          name: tool.name,
          container: tool.container ?? undefined,
          previous: tool.previous === true,
          sinceSeconds: tool.sinceSeconds ?? undefined,
        });
      } else if (query) {
        Object.assign(details, {
          namespace: query.namespace,
          name: query.name,
          resource: method === "resources" ? query.resource : undefined,
        });
      } else details.resource = "discovery";
      const key = JSON.stringify(logs ? ["logs", logs, expectedUid] : discovery ? ["discovery"] : ["resource", query]);
      const evidence = await collect(key, async () => {
        // avoid waiting for a shared log permit when Kubernetes requires an explicit container
        if (logs && !tool.container && knownPod?.requiresContainer) throw new AiReadError("LOG_BAD_REQUEST");
        const data = await readResource(connection, tool, query, signal);
        signal?.throwIfAborted();
        if (discovery) {
          catalog = data as AiDiscoveredResource[];
          return { result: { resources: catalog, bounded: true } };
        }
        if (query) {
          if (
            expectedUid &&
            query.kind === "Pod" &&
            query.name &&
            (data as { metadata?: { uid?: unknown } })?.metadata?.uid !== expectedUid
          )
            throw new AiReadError("POD_CHANGED");
          let result = withPodReferences(data, summarizeAiResource(data, query), podReferences, query.kind, indexByPod);
          const list = data as { items?: unknown; metadata?: { continue?: unknown } } | undefined;
          const token = list?.metadata?.continue;
          if (Array.isArray(list?.items) && typeof token === "string" && token) {
            const nextPage = `page-${pages.size + 1}`;
            pages.set(nextPage, { scope, token });
            result = { ...(result as object), truncated: true, nextPage };
          }
          references.push(...collectAiReferences(result, query));
          // only the local diagnostics code needs controller identities and selectors
          return { result, data: ["Pod", "ReplicaSet", "Deployment"].includes(query.kind) ? data : undefined };
        }
        if (expectedUid) await verifyLogSource(connection, tool, expectedUid, signal);
        const result = summarizeAiLogs(data, tool.sinceSeconds);
        details.sampledNonemptyLines = result.sampledNonemptyLines;
        return { result };
      });
      if (
        evidence.cached &&
        expectedUid &&
        query?.kind === "Pod" &&
        query.name &&
        evidence.data &&
        (evidence.data as { metadata?: { uid?: unknown } }).metadata?.uid !== expectedUid
      )
        throw new AiReadError("POD_CHANGED");
      return evidence;
    } catch (error) {
      return failed(error);
    }
  };

  return {
    reads,
    references,
    get exhausted() {
      return attempts >= MAX_AI_READ_ROUNDS;
    },
    async read(tool: AiReadRequest) {
      // raw cluster objects are never returned to the provider
      const { result, cached } = await runRead(tool);
      return { tool, result, cached };
    },
  };
}
