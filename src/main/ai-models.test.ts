import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({ handle: vi.fn(), removeHandler: vi.fn() }));
vi.mock("electron", () => ({ BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) }, ipcMain: ipc }));

import { parseAiModels, readAiModels, startAiModels } from "./ai-models";

const model = {
  slug: "example-model",
  display_name: "Example model",
  visibility: "list",
  default_reasoning_level: "medium",
  supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
};

describe("local AI model catalog", () => {
  it("distinguishes unlisted speed tiers from missing catalog metadata", () => {
    const parse = (tiers: string[]) => parseAiModels({ models: [{ ...model, additional_speed_tiers: tiers }] })[0];
    expect(parse(["fast", "unknown"]).speedTiers).toEqual(["fast"]);
    expect(parse(["fast", "ultrafast"]).speedTiers).toEqual(["fast", "ultrafast"]);
    expect(parse([]).speedTiers).toEqual([]);
    expect(parseAiModels({ models: [model] })[0].speedTiers).toBeUndefined();
  });
  it("returns only bounded model metadata and supported effort values", () => {
    expect(
      parseAiModels({
        models: [
          {
            ...model,
            endpoint: "sensitive",
            identity: "private",
            supported_reasoning_levels: [
              ...model.supported_reasoning_levels,
              { effort: "--unsafe" },
              { effort: "high" },
              { effort: "ultra" },
            ],
          },
        ],
      }),
    ).toEqual([
      {
        id: "example-model",
        label: "Example model",
        defaultReasoningEffort: "medium",
        reasoningEfforts: ["low", "medium", "high", "ultra"],
      },
    ]);
  });
  it("ignores hidden, malformed and duplicate models and invalid defaults", () => {
    expect(
      parseAiModels({
        models: [
          null,
          { ...model, visibility: "hide" },
          { ...model, slug: "--invalid" },
          { ...model, display_name: "https://example.invalid", default_reasoning_level: "invalid" },
          model,
        ],
      }),
    ).toEqual([
      {
        id: "example-model",
        label: "example-model",
        defaultReasoningEffort: "",
        reasoningEfforts: ["low", "medium", "high"],
      },
    ]);
    expect(parseAiModels({ models: {} })).toEqual([]);
  });
  it("falls back safely for missing, invalid and oversized cache files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ai-models-"));
    try {
      expect(await readAiModels(directory)).toEqual([]);
      await writeFile(join(directory, "models_cache.json"), "invalid");
      expect(await readAiModels(directory)).toEqual([]);
      await writeFile(join(directory, "models_cache.json"), " ".repeat(2 * 1024 * 1024 + 1));
      expect(await readAiModels(directory)).toEqual([]);
      await writeFile(join(directory, "models_cache.json"), JSON.stringify({ models: [model] }));
      expect(await readAiModels(directory)).toHaveLength(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it("uses the CLI model catalog for API while retaining metadata for the explicit default", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ai-api-models-"));
  await writeFile(join(directory, "models_cache.json"), JSON.stringify({ models: [model] }));
  vi.stubEnv("CODEX_HOME", directory);
  const stop = startAiModels();
  try {
    const handler = ipc.handle.mock.calls.at(-1)![1];
    const models = await handler({ sender: {}, senderFrame: { url: "https://renderer.freelens.app/" } }, "codex-api");
    expect(models).toEqual([
      {
        id: "example-model",
        label: "Example model",
        reasoningEfforts: ["low", "medium", "high"],
        defaultReasoningEffort: "medium",
      },
      {
        id: "gpt-6.1-sol",
        label: "GPT-6.1 Sol",
        reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultReasoningEffort: "medium",
      },
      ...["Sol", "Astra"].map((name) => ({
        id: `gpt-6.2-${name.toLowerCase()}`,
        label: `GPT-6.2 ${name}`,
        reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultReasoningEffort: "low",
      })),
      {
        id: "gpt-6.3-astra",
        label: "GPT-6.3 Astra",
        reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultReasoningEffort: "medium",
      },
    ]);
  } finally {
    stop();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

vi.mock("./power-ipc", async () => {
  const electron = await import("electron");
  return {
    powerIpc: {
      ...electron.ipcMain,
      sendToFrame: (frame: import("electron").WebFrameMain, channel: string, ...args: unknown[]) =>
        frame.send(channel, ...args),
      sendToContents: (sender: import("electron").WebContents, channel: string, ...args: unknown[]) =>
        sender.send(channel, ...args),
    },
  };
});
