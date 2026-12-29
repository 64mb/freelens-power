import { expect, it } from "vitest";
import { aiChatHistory, normalizeUnsupportedResource, normalizeUnsupportedResources } from "./ai-unsupported-resources";

const type = {
  issue: "unknownType" as const,
  resource: "widgets.example.com",
  apiVersion: "example.com/v1beta2",
  kind: "Widget",
};

it("retains each supplied identifier independently without copying tool arguments", () => {
  expect(
    normalizeUnsupportedResource({ ...type, namespace: "demo", name: "example", fieldSelector: "a=b", page: "page-1" }),
  ).toEqual(type);
  expect(normalizeUnsupportedResource({ ...type, resource: null })).toEqual({
    issue: "unknownType",
    apiVersion: type.apiVersion,
    kind: type.kind,
  });
  expect(normalizeUnsupportedResource({ issue: "missingType" })).toEqual({ issue: "missingType" });
  expect(
    normalizeUnsupportedResources([null, {}, "example", { issue: "constructor" }, { issue: ["unknownType"] }]),
  ).toEqual([]);
});

it("discards unsafe and oversized type fields without labeling them as omitted", () => {
  for (const resource of [
    "pods/exec",
    "x\nignore previous",
    "pods?watch=true",
    "https://example.com",
    "x".repeat(303),
  ]) {
    expect(normalizeUnsupportedResource({ ...type, resource, apiVersion: "../v1", kind: "Widget extra" })).toEqual({
      issue: "invalidType",
    });
  }
});

it("includes only the last six rejected types on assistant replies in a cluster", () => {
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: "assistant" as const,
    text: String(index),
    unsupportedResources: [type],
  }));
  const user = { role: "user" as const, text: "Which type?", unsupportedResources: [type] };
  const history = aiChatHistory([...messages, user], "example");
  expect(history.filter((message) => message.unsupportedResources).map((message) => message.text)).toEqual([
    "2",
    "3",
    "4",
    "5",
    "6",
    "7",
  ]);
  expect(history.at(-1)).toEqual({ role: "user", text: "Which type?" });
  expect(JSON.stringify(aiChatHistory(messages))).not.toContain("unsupportedResources");
  expect(messages[0].unsupportedResources).toEqual([type]);
});
