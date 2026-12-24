import { AI_READ_FAILURES, type AiReadFailure } from "../common/ai";

export class AiReadError extends Error {
  constructor(readonly code: AiReadFailure) {
    super(`${code}: ${AI_READ_FAILURES[code]}`);
  }
}

// the host throws some Kubernetes statuses directly and wraps others in [error]
export function nativeReadError(failure: unknown, logs = false): AiReadError {
  if (failure instanceof AiReadError) return failure;
  const status = failure as { code?: unknown; error?: { code?: unknown } } | undefined;
  const code = status?.code ?? status?.error?.code;
  switch (code) {
    case 400:
    case 422:
      return new AiReadError(logs ? "LOG_BAD_REQUEST" : "BAD_REQUEST");
    case 401:
      return new AiReadError("UNAUTHENTICATED");
    case 403:
      return new AiReadError("FORBIDDEN");
    case 404:
      return new AiReadError("NOT_FOUND");
    case 410:
      return new AiReadError("EXPIRED");
    case 429:
      return new AiReadError("THROTTLED");
    case 408:
    case 504:
      return new AiReadError("TIMEOUT");
    default:
      return new AiReadError(
        typeof code === "number" && code >= 500 && code < 600 ? "SERVER_ERROR" : "READ_UNAVAILABLE",
      );
  }
}
