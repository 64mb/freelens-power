import { expect, it, vi } from "vitest";

vi.mock("@freelensapp/extensions", () => ({ Common: { Store: { ExtensionStore: class {} } } }));

import { AiPreferencesStore } from "./ai-preferences-store";

it("retains existing CLI preferences while separately roundtripping the API provider and conversations", () => {
  const store = new AiPreferencesStore();
  store.fromStore({
    provider: "codex-api",
    model: "local-cli-model",
    reasoningEffort: "ultra",
    codexApiModel: "gpt-6.1-sol",
    codexApiReasoningEffort: "max",
    codexApiServiceTier: "ultrafast",
    conversations: { example: [{ role: "assistant", text: "Ready", provider: "codex-api" }] },
  });
  expect(store.toJSON()).toMatchObject({
    provider: "codex-api",
    model: "local-cli-model",
    reasoningEffort: "ultra",
    codexApiModel: "gpt-6.1-sol",
    codexApiReasoningEffort: "max",
    codexApiServiceTier: "ultrafast",
    conversations: { example: [{ role: "assistant", text: "Ready", provider: "codex-api" }] },
  });
  const restored = new AiPreferencesStore();
  restored.fromStore(store.toJSON());
  expect(restored.toJSON()).toEqual(store.toJSON());
});

it("restores only the rejected type on the original cluster answer and clears it with the conversation", () => {
  const store = new AiPreferencesStore();
  const type = { issue: "unknownType" as const, resource: "widgets.example.com" };
  const unsupportedResources = [{ ...type, namespace: "private-example", labelSelector: "app=private-name" }];
  const question = { role: "user" as const, text: "Check resources" };
  const reply = { role: "assistant" as const, text: "Read failed" };
  const messages = [
    { ...question, unsupportedResources },
    { ...reply, unsupportedResources },
  ];
  store.setMessages("example", messages);
  store.setMessages("global", messages);
  const restored = new AiPreferencesStore();
  restored.fromStore(store.toJSON());
  expect(restored.toJSON().conversations).toEqual({
    example: [question, { ...reply, unsupportedResources: [type] }],
    global: [question, reply],
  });
  restored.setMessages("example", []);
  expect(JSON.stringify(restored.toJSON().conversations)).not.toContain("unsupportedResources");
});

it("keeps keys outside normal settings and restores API defaults for older preferences", () => {
  const store = new AiPreferencesStore();
  store.fromStore({
    provider: "codex-api",
    codexApiReasoningEffort: "ultra",
    apiKey: "sk-example-not-real-123456789",
  } as any);
  expect(store.codexApiReasoningEffort).toBe("low");
  expect(store.codexApiServiceTier).toBe("default");
  expect(JSON.stringify(store.toJSON())).not.toContain("sk-example");
  expect(JSON.stringify(store.toJSON())).not.toContain("apiKey");
  store.fromStore({ model: "local-cli-model" });
  expect(store.provider).toBe("codex");
  expect(store.model).toBe("local-cli-model");
  expect(store.codexApiModel).toBe("gpt-6.1-sol");
  expect(store.codexApiReasoningEffort).toBe("low");
});

it("defaults missing and empty API effort to low while preserving explicit choices and CLI defaults", () => {
  const store = new AiPreferencesStore();
  expect(store.codexApiReasoningEffort).toBe("low");
  expect(store.reasoningEffort).toBe("");
  store.fromStore({ codexApiReasoningEffort: "" });
  expect(store.codexApiReasoningEffort).toBe("low");
  store.fromStore({ codexApiReasoningEffort: "medium", reasoningEffort: "high" });
  expect(store.codexApiReasoningEffort).toBe("medium");
  expect(store.reasoningEffort).toBe("high");
});
