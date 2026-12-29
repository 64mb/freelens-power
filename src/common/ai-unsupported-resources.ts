import type { AiChatMessage } from "./ai";

const historyLimit = 6;

export const AI_RESOURCE_ISSUES = {
  missingType: "No resource type supplied",
  missingVersion: "Specify the API version with the kind",
  unknownType: "Type not recognized for this request",
  typeMismatch: "Resource, API version or kind mismatch",
  getUnsupported: "API discovery does not advertise individual reads",
  listUnsupported: "API discovery does not advertise listing",
  discoveryUnavailable: "API discovery unavailable",
  invalidType: "Invalid resource type",
};

export interface AiUnsupportedResource {
  issue: keyof typeof AI_RESOURCE_ISSUES;
  method?: "pods" | "nodes";
  resource?: string;
  apiVersion?: string;
  kind?: string;
}

// only retain type identifiers, never the original tool arguments or a server error
export function normalizeUnsupportedResource(value: unknown): AiUnsupportedResource | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { issue, method, resource, apiVersion, kind } = value as AiUnsupportedResource;
  if (typeof issue !== "string" || !Object.hasOwn(AI_RESOURCE_ISSUES, issue)) return;
  const result: AiUnsupportedResource = { issue };
  if (method === "pods" || method === "nodes") result.method = method;
  if (resource != null) {
    if (typeof resource === "string" && /^[A-Za-z][A-Za-z0-9-]{0,100}(?:\.[a-z0-9][a-z0-9.-]{0,200})?$/.test(resource))
      result.resource = resource;
    else result.issue = "invalidType";
  }
  if (apiVersion != null) {
    if (
      typeof apiVersion === "string" &&
      apiVersion.length <= 253 &&
      /^(?:[a-z0-9][a-z0-9.-]{0,200}\/)?v[0-9]+(?:(?:alpha|beta)[0-9]+)?$/.test(apiVersion)
    )
      result.apiVersion = apiVersion;
    else result.issue = "invalidType";
  }
  if (kind != null) {
    if (typeof kind === "string" && /^[A-Za-z][A-Za-z0-9]{0,100}$/.test(kind)) result.kind = kind;
    else result.issue = "invalidType";
  }
  return result;
}

export function normalizeUnsupportedResources(value: unknown): AiUnsupportedResource[] {
  if (!Array.isArray(value)) return [];
  return value.slice(-historyLimit).flatMap((item) => normalizeUnsupportedResource(item) ?? []);
}

// keep the most recent failures on their original answers, including across short follow-ups
export function aiChatHistory(messages: AiChatMessage[], clusterId?: string): AiChatMessage[] {
  let remaining = clusterId ? historyLimit : 0;
  const history: AiChatMessage[] = messages.map(({ role, text }) => ({ role, text }));
  for (let index = history.length - 1; index >= 0 && remaining; index--) {
    if (history[index].role !== "assistant") continue;
    const types = normalizeUnsupportedResources(messages[index].unsupportedResources).slice(-remaining);
    if (types.length) history[index].unsupportedResources = types;
    remaining -= types.length;
  }
  return history;
}
