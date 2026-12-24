import { expect, it } from "vitest";
import { summarizeAiResource } from "./ai-resources";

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
