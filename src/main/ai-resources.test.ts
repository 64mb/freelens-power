import { expect, it } from "vitest";
import { aiReadQuery, summarizeAiResource } from "./ai-resources";

it.each([
  "v1",
  "events.k8s.io/v1",
])("keeps %s event evidence in crowded lists and masks embedded payloads", (apiVersion) => {
  const lastObserved = "2026-01-01T10:00:00Z";
  const target = { kind: "Pod", namespace: "default", name: "example" };
  const message = JSON.stringify({ kind: "Secret", data: { setting: "private-value" } });
  const item = {
    metadata: {
      name: "event-1",
      namespace: "default",
      managedFields: [{ manager: "x".repeat(900) }],
      annotations: { other: "y".repeat(800) },
    },
    reason: "FailedScheduling",
    type: "Warning",
    ...(apiVersion === "v1"
      ? { count: 3, lastTimestamp: lastObserved, involvedObject: target, message }
      : { series: { count: 3, lastObservedTime: lastObserved }, regarding: target, note: message }),
  };
  const result = summarizeAiResource({ items: [item] }, { apiVersion, kind: "Event" }, 300);
  expect(result).toMatchObject({
    truncated: true,
    items: [
      {
        name: "event-1",
        target,
        reason: "FailedScheduling",
        count: 3,
        lastObserved,
        message: expect.stringContaining("[REDACTED]"),
      },
    ],
  });
  expect(JSON.stringify(result)).not.toContain("private-value");
  expect(item.metadata.managedFields).toHaveLength(1);
});

it("bounds long event messages and preserves their target", () => {
  const result = summarizeAiResource(
    {
      kind: "Event",
      metadata: { name: "event-1" },
      involvedObject: { kind: "Pod", name: "example" },
      reason: "BackOff",
      message: '"'.repeat(5000),
    },
    undefined,
    300,
  );
  expect(result).toMatchObject({ target: { name: "example" }, truncated: true, reason: "BackOff" });
  expect(JSON.stringify(result).length).toBeLessThanOrEqual(900);
});

it.each(["name", "namespace"])("rejects an empty %s instead of expanding a pod read", (field) => {
  expect(() => aiReadQuery({ method: "pods", [field]: "" })).toThrow("INVALID_QUERY");
});

it("retains scheduling, eviction and scaling evidence when annotations fill the detail budget", () => {
  const metadata = { name: "example", annotations: { other: "x".repeat(900) } };
  const condition = { type: "Ready", status: "Unknown", reason: "NodeStatusUnknown" };
  const items = [
    { kind: "Pod", metadata, spec: { nodeName: "worker" }, status: { phase: "Failed", reason: "Evicted" } },
    { kind: "Node", metadata, spec: { unschedulable: true }, status: { conditions: [condition] } },
    { kind: "HorizontalPodAutoscaler", metadata, status: { currentReplicas: 2, desiredReplicas: 4 } },
  ];
  expect(summarizeAiResource({ items }, undefined, 300)).toMatchObject({
    truncated: true,
    items: [
      { nodeName: "worker", phase: "Failed", reason: "Evicted" },
      { unschedulable: true, conditions: [condition] },
      { counts: { currentReplicas: 2, desiredReplicas: 4 } },
    ],
  });
});
