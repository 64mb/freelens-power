import type { AiResourceReference } from "./ai-extras";
import type { AiUnsupportedResource } from "./ai-unsupported-resources";

export type AiProvider = "codex" | "codex-api" | "claude" | "pi";
export type AiApiServiceTier = "default" | "fast" | "ultrafast";

export const AI_READ_FAILURES = {
  NO_CLUSTER: "Open the target cluster before requesting Kubernetes data.",
  CONTEXT_CHANGED: "The cluster context changed during the request. Start a new request in the intended cluster.",
  UNKNOWN_POD_REF: "Use a ref from this question or the exact pod namespace and name.",
  POD_CHANGED: "The pod was replaced during the read. Discard its logs and inspect the new pod in a new question.",
  INVALID_PAGE: "Use nextPage from this question with the original list filters.",
  INVALID_QUERY: "Check the object name, namespace and filters. A named namespaced object needs its namespace.",
  INVALID_LOG_QUERY: "Provide a pod ref or its exact name and namespace, and a valid container name.",
  BAD_REQUEST: "Check the selector or resource arguments.",
  LOG_BAD_REQUEST: "Inspect the pod, select an exact container and check whether a previous instance exists.",
  UNAUTHENTICATED: "The cluster API requires authentication.",
  FORBIDDEN: "The API denied this specific read. Other resources and scopes may still be accessible.",
  NOT_FOUND: "The requested object or API path was not found. Check the namespace and current names.",
  EXPIRED: "The list snapshot expired. Narrow the query.",
  THROTTLED: "The cluster API rate-limited the request.",
  TIMEOUT: "The read timed out. Narrow the scope.",
  SERVER_ERROR: "The cluster API or proxy is unavailable.",
  UNSUPPORTED_RESOURCE: "Discover available resources before querying an unknown type.",
  READ_UNAVAILABLE: "The read failed. No authorization cause can be inferred.",
};

export type AiReadFailure = keyof typeof AI_READ_FAILURES;

interface AiReadDetails {
  unsupportedResource?: AiUnsupportedResource;
  readId?: string;
  namespace?: string;
  name?: string;
  resource?: string;
  container?: string;
  previous?: boolean;
  sinceSeconds?: number;
  sampledNonemptyLines?: number;
  durationMs?: number;
}

export interface AiReadActivity extends AiReadDetails {
  reason?: AiReadFailure;
  method: "pods" | "nodes" | "resources" | "logs" | "dashboard";
  status: "ok" | "unavailable";
}

export interface AiChatMessage {
  role: "user" | "assistant";
  text: string;
  unsupportedResources?: AiUnsupportedResource[];
}

export interface AiChatRequest {
  provider?: AiProvider;
  apiWebSocket?: boolean;
  apiServiceTier?: AiApiServiceTier;
  terminalSnapshot?: import("./ai-terminal-context").AiTerminalSnapshot;
  requestId?: string;
  messages: AiChatMessage[];
  context: {
    clusterId?: string;
    screen?: string;
    resource?: { kind?: string; namespace?: string; name?: string };
  };
  workspace?: "power-logs" | "dashboard";
  systemPrompt?: string;
  reasoningEffort?: string;
  model: string;
  speed: AiApiServiceTier;
}

export interface AiChatTimings {
  totalMs: number;
  modelMs?: number;
  readMs?: number;
  rounds?: number;
}

export interface AiChatResponse {
  timings?: AiChatTimings;
  references?: AiResourceReference[];
  provider?: AiProvider;
  text: string;
  reads?: AiReadActivity[];
}

export const AI_CHAT_CHANNEL = "freelens-power:ai-chat";

export type AiFailureCode =
  | "API_AUTHENTICATION"
  | "API_RATE_LIMIT"
  | "API_FAILURE"
  | "API_MODEL_UNAVAILABLE"
  | "API_OPTION_UNSUPPORTED"
  | "API_REASONING_MODE_UNSUPPORTED"
  | "API_REASONING_EFFORT_UNSUPPORTED"
  | "API_VERBOSITY_UNSUPPORTED"
  | "API_TOOLS_UNSUPPORTED"
  | "API_SERVICE_TIER"
  | "API_QUOTA"
  | "API_NETWORK"
  | "API_STREAM_INTERRUPTED"
  | "API_TLS"
  | "API_PERMISSION"
  | "API_REGION_UNSUPPORTED"
  | "API_REQUEST_REJECTED"
  | "API_SERVER_UNAVAILABLE"
  | "API_SESSION_EXPIRED"
  | "CLI_TLS_CERTIFICATE"
  | "CLI_FAILURE"
  | "INVALID_REPLY"
  | "READ_LIMIT"
  | "TIMEOUT"
  | "CANCELLED"
  | "INPUT_LIMIT"
  | "UNAVAILABLE"
  | "UNSAFE_POLICY";

export interface AiReadActivityEvent extends AiReadDetails {
  reason?: AiReadFailure;
  requestId: string;
  method: AiReadActivity["method"];
  status: "reading" | "ok" | "unavailable";
}

export const AI_READ_ACTIVITY_CHANNEL = "freelens-power:ai-read-activity";

export interface AiProgressEvent {
  requestId: string;
  phase: "model" | "reading" | "answer";
  elapsedMs: number;
  round: number;
  text?: string;
}

export const AI_PROGRESS_CHANNEL = "freelens-power:ai-progress";

export function validAiRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
}

export interface AiApiKeyStatus {
  configured: boolean;
  available: boolean;
}

export const AI_API_KEY_STATUS_CHANNEL = "freelens-power:ai-api-key-status";
export const AI_API_KEY_SET_CHANNEL = "freelens-power:ai-api-key-set";
