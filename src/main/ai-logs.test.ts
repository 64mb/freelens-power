import { describe, expect, it } from "vitest";
import { aiLogQuery, summarizeAiLogs } from "./ai-logs";

describe("AI log summaries", () => {
  it("builds only a bounded pod log GET query", () => {
    expect(aiLogQuery({ method: "logs", namespace: "default", name: "example-pod" })).toEqual({
      path: "/api/v1/namespaces/default/pods/example-pod/log",
      query: { tailLines: 100, limitBytes: 65536, follow: false, timestamps: false },
    });
    expect(() => aiLogQuery({ method: "logs", name: "example-pod" })).toThrow();
    expect(() => aiLogQuery({ method: "logs", namespace: "default", name: "../secrets" })).toThrow();
    expect(() => aiLogQuery({ method: "pods", namespace: "default", name: "example-pod" })).toThrow();
  });

  it("returns bounded log text and fixed aggregate counters", () => {
    const summary = summarizeAiLogs(
      [
        "ERROR EXAMPLE_KEY=example-sensitive timeout",
        "warning connection refused example-sensitive",
        "fatal out of memory example-sensitive",
        "permission denied example-sensitive",
        "",
        "ordinary example-sensitive",
        "",
      ].join("\n"),
    );
    expect(summary).toEqual({
      sampledNonemptyLines: 5,
      errorLines: 2,
      warningLines: 1,
      timeoutLines: 1,
      outOfMemoryLines: 1,
      connectionFailureLines: 1,
      permissionFailureLines: 1,
      lines: [
        "ERROR EXAMPLE_KEY=example-sensitive timeout",
        "warning connection refused example-sensitive",
        "fatal out of memory example-sensitive",
        "permission denied example-sensitive",
        "ordinary example-sensitive",
      ],
      boundedSample: true,
    });
    expect(JSON.stringify(summary)).toContain("example-sensitive");
    expect(JSON.stringify(summary)).toContain("EXAMPLE_KEY");
  });

  it.each(["Secret", "ConfigMap"])("hides recognized %s payload values before byte truncation", (kind) => {
    const summary = summarizeAiLogs(
      JSON.stringify({
        kind,
        apiVersion: "v1",
        metadata: { name: "example-config" },
        data: { TOKEN: "payload-value".repeat(6000) },
      }),
    );
    const text = summary.lines.join("\n");
    expect(text).toContain("TOKEN");
    expect(text).toContain("example-config");
    expect(text).not.toContain("payload-value");
    expect(text).toContain("[REDACTED]");
  });

  it("hides recognized YAML payloads while keeping ordinary environment and log text", () => {
    const summary = summarizeAiLogs(
      "kind: ConfigMap\napiVersion: v1\ndata:\n  TOKEN: payload-value\n---\nordinary TOKEN=log-value",
    );
    expect(summary.lines.join("\n")).not.toContain("payload-value");
    expect(summary.lines.join("\n")).toContain("TOKEN");
    expect(summary.lines.join("\n")).toContain("ordinary TOKEN=log-value");
  });

  it("bounds samples by lines and bytes", () => {
    expect(summarizeAiLogs("error\n".repeat(150))).toMatchObject({ sampledNonemptyLines: 100, errorLines: 100 });
    expect(summarizeAiLogs(`${"a".repeat(65536)}\nerror`)).toMatchObject({ sampledNonemptyLines: 1, errorLines: 0 });
    expect(() => summarizeAiLogs({ data: "example-sensitive" })).toThrow();
  });
  it("summarizes a single JSON log line and an empty log response as text", () => {
    expect(summarizeAiLogs('{"level":"error","message":"example-sensitive"}')).toMatchObject({
      errorLines: 1,
      sampledNonemptyLines: 1,
    });
    expect(summarizeAiLogs("")).toMatchObject({ errorLines: 0, sampledNonemptyLines: 0 });
  });
});

it("accepts only a single container name and a boolean previous flag in bounded pod logs", () => {
  const request = {
    method: "logs",
    namespace: "default",
    name: "example",
    container: "worker-1",
    previous: true,
  } as const;
  expect(aiLogQuery(request).query).toMatchObject({
    container: "worker-1",
    previous: true,
    follow: false,
    tailLines: 100,
    limitBytes: 65536,
  });
  for (const container of ["", "worker&follow=true", "../", "a".repeat(64), "bad-"]) {
    expect(() => aiLogQuery({ ...request, container })).toThrow("INVALID_LOG_QUERY");
  }
  expect(() => aiLogQuery({ ...request, previous: "true" as unknown as boolean })).toThrow("INVALID_LOG_QUERY");
});

it("bounds log windows and removes Kubernetes timestamps before redaction", () => {
  const request = { method: "logs", namespace: "default", name: "example" } as const;
  for (const sinceSeconds of [300, 900, 3600]) {
    expect(aiLogQuery({ ...request, sinceSeconds }).query).toMatchObject({
      sinceSeconds,
      timestamps: true,
      follow: false,
      tailLines: 100,
      limitBytes: 65536,
    });
  }
  for (const sinceSeconds of [0, -900, 301, 100000, 900.1, NaN, "900" as unknown as number]) {
    expect(() => aiLogQuery({ ...request, sinceSeconds })).toThrow("INVALID_LOG_QUERY");
  }
  const firstTimestamp = "2026-01-01T00:00:00.123456789Z";
  const lastTimestamp = "2026-01-01T00:01:00Z";
  const yaml = ["kind: Secret", "apiVersion: v1", "data:", "  TOKEN: private-value"].map(
    (line) => firstTimestamp + " " + line,
  );
  const logs = summarizeAiLogs([...yaml, lastTimestamp + " ---", lastTimestamp + " ERROR example"].join("\n"), 900);
  expect(logs).toMatchObject({ sinceSeconds: 900, firstTimestamp, lastTimestamp, errorLines: 1 });
  expect(logs.lines.join("\n")).not.toContain("private-value");
  expect(logs.lines.join("\n")).toContain("[REDACTED]");
  for (const zone of ["+03:00", "-04:30"]) {
    const time = `2026-01-01T10:00:00${zone}`;
    const json = JSON.stringify({ kind: "Secret", apiVersion: "v1", data: { key: "private-value" } });
    const summary = summarizeAiLogs(`${time} ${json}`, 300);
    expect(summary.firstTimestamp).toBe(time);
    expect(summary.lines.join("")).not.toContain("private-value");
  }
});
