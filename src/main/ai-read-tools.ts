import { logWindows } from "./ai-logs";

import type { AiReadRequest } from "./ai-resources";

const properties = {
  method: { type: "string", enum: ["pods", "nodes", "resources", "logs", "dashboard", "diagnose", "compare"] },
  resource: { type: ["string", "null"], description: "Plural resource or discovery for resources only." },
  ref: {
    type: ["string", "null"],
    description: "Pod ref from this question for logs or diagnose, instead of name and namespace.",
  },
  apiVersion: { type: ["string", "null"] },
  kind: { type: ["string", "null"] },
  namespace: { type: ["string", "null"], description: "Exact namespace. Null lists across namespaces." },
  name: { type: ["string", "null"], description: "Exact object name or configured dashboard widget ID." },
  container: { type: ["string", "null"], description: "Exact container for logs, diagnose or compare." },
  sinceSeconds: {
    type: ["integer", "null"],
    enum: [...logWindows, null],
    description: "Recent log window in seconds for logs, diagnose or compare.",
  },
  previous: { type: ["boolean", "null"], description: "True for logs from the previous instance of this container." },
  labelSelector: { type: ["string", "null"], description: "List filter, e.g. app=web,tier=api." },
  fieldSelector: {
    type: ["string", "null"],
    description: "List filter, e.g. metadata.name=web, status.phase=Pending or involvedObject.name=web.",
  },
  page: { type: ["string", "null"], description: "Repeat a list with its nextPage handle and the same filters." },
};

export const readToolSchema = {
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
};

export function validReadTool(tool: unknown): tool is AiReadRequest {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return false;
  const { method } = tool as AiReadRequest;
  return (
    properties.method.enum.includes(method) &&
    Object.entries(tool).every(
      ([key, value]) =>
        Object.hasOwn(properties, key) &&
        (value === null ||
          typeof value === (key === "previous" ? "boolean" : key === "sinceSeconds" ? "number" : "string")),
    )
  );
}

export const clusterReadInstructions = `The extension performs these read-only Kubernetes requests for you. Use them for live questions before claiming you cannot access a cluster. Focus on the latest question, not a general audit unless requested. Set unused fields to null.
For a named Pod use method pods with namespace and name. To find one across namespaces list pods with fieldSelector metadata.name=NAME. For workloads inspect the workload selector, then list pods with its namespace and labelSelector (comma-separated key=value). Use fieldSelector spec.nodeName=NODE or status.phase=Pending to narrow pods. A truncated result is partial. Narrow the query or repeat it with page set to nextPage. A truncated detail can be retrieved by name.
For CrashLoopBackOff diagnosis prefer method diagnose with pod ref or namespace and pod name. It selects a failing container unless specified and collects pod status, previous logs after restart, current logs and pod events in one call (up to four reads). For Deployment replica log comparisons use compare alone with namespace and Deployment name, optionally container. It checks Deployment and ReplicaSet ownership and samples up to three live replicas (up to six reads). Cite compared pods, missing evidence and limits. Never generalize from a partial sample.
For logs use method logs with ref from a returned Pod or its exact namespace and name. Use the actual pod name, never the Deployment name. Inspect containerNames and restart counts. For multiple containers specify container explicitly, including failed init containers. For restarts or CrashLoopBackOff request previous=true for the last terminated instance, and current logs separately if useful. No previous instance or an empty sample does not imply a healthy pod. Set sinceSeconds to 300, 900 or 3600 for the last 5, 15 or 60 minutes. Logs without a window return the latest tail. Diagnose and compare default to 15 minutes for current logs. Previous diagnostics cover the last terminated instance. Each log sample is capped at 100 lines and 64 KiB. State the actual window and treat counts as samples. On POD_CHANGED discard stale evidence and ask for a fresh question. For scheduling or startup failures inspect resources events with the pod namespace and fieldSelector involvedObject.name=NAME. Prefer focused reads over broad inventory. For service routing read the service by name, then list endpointslices in its namespace with labelSelector kubernetes.io/service-name=NAME.
On CONTEXT_CHANGED stop and ask the user to confirm the cluster before starting a new question. For other failures use the returned code to correct the query. If a cluster-wide list is forbidden try the relevant known namespace. Never infer a missing object from an empty partial list or an authorization problem from an unknown error. Identical reads are cached for this question. Do not retry them unchanged.`;
