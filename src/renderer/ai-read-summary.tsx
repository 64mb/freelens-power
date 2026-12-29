import { AI_READ_FAILURES, type AiChatTimings, type AiReadActivityEvent } from "../common/ai";
import {
  AI_RESOURCE_ISSUES,
  type AiUnsupportedResource,
  normalizeUnsupportedResource,
} from "../common/ai-unsupported-resources";
import { AiIcon } from "./ai-icon";
import { NativeTooltip } from "./native-tooltip";

export type ReadActivity = Omit<AiReadActivityEvent, "requestId">;

export function normalizeReadActivity(value: unknown, live = false): ReadActivity | undefined {
  if (!value || typeof value !== "object") return;
  const { method, status, reason } = value as ReadActivity;
  if (!["pods", "nodes", "resources", "logs", "dashboard"].includes(method)) return;
  if (status !== "ok" && status !== "unavailable" && !(live && status === "reading")) return;
  const source = value as ReadActivity;
  const read: ReadActivity = { method, status };
  if (status === "unavailable" && typeof reason === "string" && Object.hasOwn(AI_READ_FAILURES, reason))
    read.reason = reason;
  if (typeof source.readId === "string" && /^[a-zA-Z0-9._/-]{1,253}$/.test(source.readId)) read.readId = source.readId;
  if (validCount(source.durationMs)) read.durationMs = source.durationMs;
  if (read.reason === "UNSUPPORTED_RESOURCE") {
    read.unsupportedResource = normalizeUnsupportedResource(source.unsupportedResource);
    if (read.unsupportedResource) return read;
  }
  for (const key of ["namespace", "name", "container", "resource"] as const) {
    const field = source[key];
    if (typeof field === "string" && /^[a-zA-Z0-9._/-]{1,253}$/.test(field)) read[key] = field;
  }
  for (const key of ["sinceSeconds", "sampledNonemptyLines"] as const) {
    if (validCount(source[key])) read[key] = source[key];
  }
  if (typeof source.previous === "boolean") read.previous = source.previous;
  return read;
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function normalizeTimings(value: unknown): AiChatTimings | undefined {
  if (!value || typeof value !== "object") return;
  const { totalMs, modelMs, readMs, rounds } = value as AiChatTimings;
  if (!validCount(totalMs)) return;
  return {
    totalMs,
    modelMs: validCount(modelMs) ? modelMs : undefined,
    readMs: validCount(readMs) ? readMs : undefined,
    rounds: validCount(rounds) ? rounds : undefined,
  };
}

function duration(ms: number) {
  return ms < 1000 ? `${ms} ms` : `${Number((ms / 1000).toFixed(1))} s`;
}

function period(seconds: number) {
  if (seconds && seconds % 3600 === 0) return `${seconds / 3600} h`;
  if (seconds && seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
}

function ReadActivityLabel({ read, sharedNamespace }: { read: ReadActivity; sharedNamespace?: string }) {
  const { method, status, reason } = read;
  const detail = reason
    ? reason
        .replace(/^(LOG_|READ_)/, "")
        .toLowerCase()
        .replaceAll("_", " ")
    : status === "ok"
      ? "read"
      : status;
  const label = `${method} · ${detail}`;
  const lines = read.sampledNonemptyLines;
  const type = read.unsupportedResource;
  const target = type
    ? ((method === "resources" ? type.resource : undefined) ?? type.kind ?? type.apiVersion)
    : [read.resource, !sharedNamespace && read.namespace, read.name].filter(Boolean).join("/");
  const context = [
    type?.kind && type.kind !== target && type.kind,
    type?.apiVersion && type.apiVersion !== target && type.apiVersion,
    type && AI_RESOURCE_ISSUES[type.issue],
    read.container && `container ${read.container}`,
    read.previous !== undefined && (read.previous ? "previous" : "current"),
    read.sinceSeconds !== undefined && `last ${period(read.sinceSeconds)}`,
    lines !== undefined && `${lines} nonempty ${lines === 1 ? "line" : "lines"} sampled`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <NativeTooltip
      title={
        type
          ? AI_RESOURCE_ISSUES[type.issue]
          : reason
            ? AI_READ_FAILURES[reason]
            : target || context
              ? undefined
              : label
      }
    >
      <span data-method={method} data-status={status}>
        <AiIcon
          material={status === "reading" ? "sync" : status === "ok" ? "check_circle_outline" : "error_outline"}
          size={15}
        />
        <span>
          <span className="power-ai-read-target">{target ? `${label} · ${target}` : label}</span>
          {context && <span className="power-ai-read-context">{context}</span>}
        </span>
        {read.durationMs !== undefined && <span className="power-ai-read-duration">{duration(read.durationMs)}</span>}
      </span>
    </NativeTooltip>
  );
}

function revealExpandedReads(details: HTMLDetailsElement) {
  if (!details.open) return;
  const messages = details.closest(".power-ai-messages");
  if (!messages) return;
  const viewport = messages.getBoundingClientRect();
  const bounds = details.getBoundingClientRect();
  if (bounds.bottom <= viewport.bottom && bounds.top >= viewport.top) return;
  const top = bounds.top - viewport.top;
  messages.scrollTop += top < 0 ? top : Math.min(top, bounds.bottom - viewport.bottom + 12);
}

export interface AnswerActivity {
  reads: ReadActivity[];
  timings?: AiChatTimings;
}

export function SavedUnsupportedReads({ types }: { types: AiUnsupportedResource[] }) {
  return (
    <details className="power-ai-read-activity" onToggle={(event) => revealExpandedReads(event.currentTarget)}>
      <summary>
        {types.length} unsupported {types.length === 1 ? "request" : "requests"}
      </summary>
      {types.map((unsupportedResource, index) => (
        <ReadActivityLabel
          key={index}
          read={{
            method: unsupportedResource.method ?? "resources",
            status: "unavailable",
            reason: "UNSUPPORTED_RESOURCE",
            unsupportedResource,
          }}
        />
      ))}
    </details>
  );
}

export function AiReadSummary({ reads, timings }: AnswerActivity) {
  if (!reads.length && !timings) return null;
  const namespace = reads[0]?.namespace;
  const sharedNamespace =
    reads.length > 1 && reads.every((read) => read.namespace === namespace) ? namespace : undefined;
  const failed = reads.filter((read) => read.status === "unavailable").length;
  const pending = reads.filter((read) => read.status === "reading").length;
  const summary = [
    reads.length && `${reads.length} ${reads.length === 1 ? "read" : "reads"}`,
    pending && `${pending} in progress`,
    failed && `${failed} unavailable`,
    timings && `${duration(timings.totalMs)} total`,
  ]
    .filter(Boolean)
    .join(" · ");
  const breakdown = [
    timings?.modelMs !== undefined && `Model ${duration(timings.modelMs)}`,
    timings?.readMs !== undefined && `Reads ${duration(timings.readMs)}`,
    timings?.rounds !== undefined && `${timings.rounds} ${timings.rounds === 1 ? "round" : "rounds"}`,
  ]
    .filter(Boolean)
    .join(" · ");
  if (!reads.length && !breakdown) return <div className="power-ai-read-activity">{summary}</div>;
  return (
    <details className="power-ai-read-activity" onToggle={(event) => revealExpandedReads(event.currentTarget)}>
      <summary>{summary}</summary>
      {breakdown && <div className="power-ai-read-breakdown">{breakdown}</div>}
      {sharedNamespace && <div>Namespace · {sharedNamespace}</div>}
      {reads.map((read, index) => (
        <ReadActivityLabel key={read.readId ?? index} read={read} sharedNamespace={sharedNamespace} />
      ))}
    </details>
  );
}
