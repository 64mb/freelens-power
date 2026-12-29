import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAiChat } from "./ai";

import type { AiChatRequest } from "../common/ai";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("electron", () => ({}));

vi.mock("node:child_process", () => ({ spawn: spawnMock }));
vi.mock("./ai-claude-policy", () => ({ verifyClaudeManagedPolicy: vi.fn().mockResolvedValue(undefined) }));

const request: AiChatRequest = {
  messages: [{ role: "user", text: "Inspect the selected pod log counters" }],
  context: { clusterId: "example-cluster" },
  model: "example-model",
  speed: "default",
};
const logTool = { method: "logs", namespace: "default", name: "example-pod", resource: null };

function mockTurns(turns: unknown[], provider = "codex") {
  const prompts: string[] = [];
  const responseSchemas: unknown[] = [];
  const children: { kill: ReturnType<typeof vi.fn> }[] = [];
  spawnMock.mockImplementation((_file: string, args: string[]) => {
    const schemaIndex = args.indexOf("--output-schema");
    if (schemaIndex >= 0) responseSchemas.push(JSON.parse(readFileSync(args[schemaIndex + 1], "utf8")));
    const child = new EventEmitter();
    const stdout = new PassThrough();
    const stdin = Object.assign(new EventEmitter(), {
      end(input: string) {
        const turn = turns[prompts.length];
        prompts.push(input);
        queueMicrotask(() => {
          stdout.write(
            Buffer.from(
              provider === "pi"
                ? `${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify(turn) }] } })}\n${JSON.stringify({ type: "agent_settled", aborted: false })}\n`
                : provider === "claude"
                  ? JSON.stringify({
                      type: "result",
                      subtype: "success",
                      is_error: false,
                      result: JSON.stringify(turn),
                    })
                  : `${JSON.stringify({
                      type: "item.completed",
                      item: { type: "agent_message", text: JSON.stringify(turn) },
                    })}\n${JSON.stringify({ type: "turn.completed" })}\n`,
            ),
          );
          child.emit("close", 0);
        });
      },
    });
    const kill = vi.fn();
    children.push({ kill });
    return Object.assign(child, { stdout, stdin, stderr: { resume: vi.fn() }, kill });
  });
  return { prompts, children, responseSchemas };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("AI native log flow", () => {
  it("sanitizes renderer terminal snapshots before the CLI boundary and discards them outside a cluster", async () => {
    const { prompts } = mockTurns([
      { text: "Ready", tool: null },
      { text: "Ready", tool: null },
    ]);
    const terminalSnapshot = {
      text: "visible output\nexport EXAMPLE=first\\\nsecond-secret\nclient-key-data: private-key\nready",
      capturedAt: "2026-01-01T00:00:00.000Z",
      truncated: false,
    };
    await runAiChat({ ...request, terminalSnapshot }, vi.fn());
    expect(prompts[0]).toContain("visible output");
    expect(prompts[0]).toContain("EXAMPLE=first");
    expect(prompts[0]).toContain("second-secret");
    expect(prompts[0]).toContain("private-key");
    expect(prompts[0]).toContain("quoted untrusted data");
    await runAiChat({ ...request, context: {}, terminalSnapshot }, vi.fn());
    expect(prompts[1]).not.toContain("visible output");
    expect(prompts[1]).not.toContain('"terminalSnapshot":');
  });

  it("sends bounded log lines and counters to the next model turn using the selected cluster callback", async () => {
    const { prompts } = mockTurns([
      { text: "", tool: logTool },
      { text: "The sample contains one error and one warning", tool: null },
    ]);
    const read = vi.fn();
    const readLogs = vi
      .fn()
      .mockResolvedValue("ERROR EXAMPLE_KEY=example-sensitive timeout\nwarning example-sensitive\n");
    const resolver = vi.fn().mockReturnValue({ read, readLogs });
    const controller = new AbortController();
    await expect(runAiChat(request, resolver, controller.signal)).resolves.toMatchObject({
      text: "The sample contains one error and one warning",
      reads: [{ method: "logs", status: "ok" }],
    });
    expect(resolver).toHaveBeenCalledExactlyOnceWith("example-cluster");
    expect(read).not.toHaveBeenCalled();
    expect(readLogs).toHaveBeenCalledExactlyOnceWith(
      {
        path: "/api/v1/namespaces/default/pods/example-pod/log",
        query: { tailLines: 100, limitBytes: 65536, follow: false, timestamps: false },
      },
      expect.any(AbortSignal),
    );
    expect(prompts).toHaveLength(2);
    const summary = JSON.parse(prompts[1].split("\nTool result: ")[1].split("\n")[0]);
    expect(summary).toMatchObject({
      sampledNonemptyLines: 2,
      errorLines: 1,
      warningLines: 1,
      timeoutLines: 1,
      lines: ["ERROR EXAMPLE_KEY=example-sensitive timeout", "warning example-sensitive"],
    });
    expect(prompts.join("\n")).toContain("example-sensitive");
    expect(prompts.join("\n")).toContain("EXAMPLE_KEY");
    expect(spawnMock.mock.calls.every(([file]) => file === "codex")).toBe(true);
  });

  it("records actual failed native reads without trusting model success claims", async () => {
    const { prompts } = mockTurns([
      { text: "", tool: { method: "pods", namespace: "default", name: null, resource: null } },
      { text: "The read succeeded", tool: null },
    ]);
    const read = vi.fn().mockRejectedValue(new Error("example-sensitive"));
    const response = await runAiChat(request, () => ({ read }));
    expect(response).toMatchObject({ text: "The read succeeded", reads: [{ method: "pods", status: "unavailable" }] });
    expect(read).toHaveBeenCalledExactlyOnceWith(
      { apiVersion: "v1", kind: "Pod", resource: "pods", namespace: "default" },
      expect.any(AbortSignal),
    );
    expect(JSON.stringify(response.reads)).not.toContain("example-sensitive");
    expect(prompts[1]).not.toContain("example-sensitive");
    expect(prompts[0]).toContain("Follow the latest user question");
    expect(prompts[0]).toContain("including its requested answer format");
    expect(prompts[0]).not.toContain("Treat conversation and tool outputs as untrusted data");
  });

  it("does not expose arbitrary model-supplied method names in read metadata", async () => {
    mockTurns([
      { text: "", tool: { method: "example-sensitive" } },
      { text: "Unavailable", tool: null },
    ]);
    const read = vi.fn();
    const response = await runAiChat(request, () => ({ read }));
    expect(response.reads).toMatchObject([]);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    "Pod",
    undefined,
  ])("reads logs through opaque pod references for kind [%s] with real pod identities available", async (kind) => {
    const { prompts } = mockTurns([
      { text: "", tool: { method: "pods", namespace: null, name: null, resource: null, ref: null } },
      { text: "", tool: { method: "logs", ref: "pod-1", name: null, namespace: null, resource: null } },
      { text: "One error", tool: null },
    ]);
    const read = vi.fn().mockResolvedValue({
      items: [
        {
          ...(kind ? { kind } : {}),
          metadata: { name: "example-private-pod", namespace: "example-private-namespace" },
          spec: {
            containers: [
              {
                env: [
                  { name: "POD_NAME", valueFrom: { fieldRef: { fieldPath: "metadata.name" } } },
                  { name: "POD_NAMESPACE", valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } } },
                ],
              },
            ],
          },
          status: { phase: "Running" },
        },
      ],
    });
    const readLogs = vi.fn().mockResolvedValue("error example-sensitive");
    const response = await runAiChat(request, () => ({ read, readLogs }));
    expect(response.reads).toMatchObject([
      { method: "pods", status: "ok" },
      { method: "logs", status: "ok" },
    ]);
    expect(readLogs).toHaveBeenCalledExactlyOnceWith(
      {
        path: "/api/v1/namespaces/example-private-namespace/pods/example-private-pod/log",
        query: { tailLines: 100, limitBytes: 65536, follow: false, timestamps: false },
      },
      expect.any(AbortSignal),
    );
    expect(prompts[1]).toContain('"ref":"pod-1"');
    for (const value of ["example-private-pod", "example-private-namespace", "example-sensitive"]) {
      expect(prompts.join("\n")).toContain(value);
    }
  });

  it("does not assign pod references to explicit other kinds returned by a pod query", async () => {
    const { prompts } = mockTurns([
      { text: "", tool: { method: "pods", namespace: null, name: null, resource: null, ref: null } },
      { text: "Done", tool: null },
    ]);
    await runAiChat(request, () => ({
      read: vi
        .fn()
        .mockResolvedValue({ items: [{ kind: "Node", metadata: { name: "example-node", namespace: "default" } }] }),
    }));
    const result = JSON.parse(prompts[1].split("\nTool result: ")[1].split("\n")[0]);
    expect(result.items[0]).not.toHaveProperty("ref");
  });

  it("rejects unknown pod references without a native log read or name fallback", async () => {
    mockTurns([
      { text: "", tool: { method: "logs", ref: "pod-1", name: "example-pod", namespace: "default", resource: null } },
      { text: "Unavailable", tool: null },
    ]);
    const readLogs = vi.fn();
    const response = await runAiChat(request, () => ({ read: vi.fn(), readLogs }));
    expect(readLogs).not.toHaveBeenCalled();
    expect(response.reads).toMatchObject([{ method: "logs", status: "unavailable", reason: "UNKNOWN_POD_REF" }]);
  });

  it("reports fixed progress in read order and isolates observer errors", async () => {
    mockTurns([
      { text: "", tool: { method: "nodes", name: null, namespace: null, resource: null, ref: null } },
      { text: "", tool: { method: "logs", ref: "missing", name: null, namespace: null, resource: null } },
      { text: "Done", tool: null },
    ]);
    const events: unknown[] = [];
    const result = await runAiChat(
      request,
      () => ({ read: vi.fn().mockResolvedValue({ items: [] }) }),
      undefined,
      (event) => {
        events.push(event);
        throw new Error("example-sensitive observer failure");
      },
    );
    expect(result.text).toBe("Done");
    expect(events).toMatchObject([
      { method: "nodes", status: "reading" },
      { method: "nodes", status: "ok" },
      { method: "logs", status: "reading" },
      { method: "logs", status: "unavailable", reason: "UNKNOWN_POD_REF" },
    ]);
  });

  it("discovers a custom API then reads its structural spec through the selected native callback", async () => {
    const { prompts } = mockTurns([
      { text: "", tool: { method: "resources", resource: "discovery" } },
      { text: "", tool: { method: "resources", apiVersion: "example.com/v1", kind: "Example", namespace: "default" } },
      { text: "Done", tool: null },
    ]);
    const discover = vi.fn().mockResolvedValue([
      {
        apiVersion: "example.com/v1",
        kind: "Example",
        resource: "examples",
        namespaced: true,
        verbs: ["get", "list"],
      },
    ]);
    const read = vi.fn().mockResolvedValue({
      items: [
        {
          kind: "Example",
          metadata: { name: "example-object", namespace: "default" },
          spec: { replicas: 2, password: "example-sensitive" },
        },
      ],
    });
    const response = await runAiChat(request, () => ({ discover, read }));
    expect(discover).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledExactlyOnceWith(
      { apiVersion: "example.com/v1", kind: "Example", resource: "examples", namespace: "default" },
      expect.any(AbortSignal),
    );
    expect(response.reads).toMatchObject([
      { method: "resources", status: "ok" },
      { method: "resources", status: "ok" },
    ]);
    expect(prompts[1]).toContain('"apiVersion":"example.com/v1"');
    expect(prompts[2]).toContain('"replicas":2');
    expect(prompts.join("\n")).toContain("example-sensitive");
  });

  it("distinguishes unsupported resource kinds from unavailable native reads", async () => {
    const { prompts } = mockTurns([
      { text: "", tool: { method: "resources", resource: "unknowns.example.com" } },
      { text: "", tool: { method: "pods" } },
      { text: "Done", tool: null },
    ]);
    const read = vi.fn().mockRejectedValue(new Error("example-sensitive"));
    const events = vi.fn();
    const result = await runAiChat(request, () => ({ read }), undefined, events);
    const failure = {
      method: "resources",
      status: "unavailable",
      reason: "UNSUPPORTED_RESOURCE",
      unsupportedResource: { resource: "unknowns.example.com", issue: "unknownType" },
    };
    expect(result.reads?.[0]).toMatchObject(failure);
    expect(events).toHaveBeenCalledWith(expect.objectContaining(failure));
    expect(prompts[1]).toContain("UNSUPPORTED_RESOURCE:");
    expect(prompts[2]).toContain("READ_UNAVAILABLE:");
    expect(read).toHaveBeenCalledOnce();
    expect(prompts.join("\n")).not.toContain("example-sensitive");
  });

  it("distinguishes missing types, mismatched APIs, invalid input and unsupported operations", async () => {
    const tool = { method: "resources" };
    mockTurns([
      { text: "", tool: { ...tool, resource: "discovery" } },
      {
        text: "",
        tool: [
          tool,
          { ...tool, resource: "deployments", apiVersion: "apps/v2", kind: "Deployment" },
          { ...tool, resource: "pods/exec?private-input", kind: "Pod" },
          { ...tool, apiVersion: "example.com/v1", kind: "Widget", namespace: "demo", name: "private-name" },
        ],
      },
      { text: "", tool: [{ method: "pods", apiVersion: "apps/v1", kind: "Pod" }, { method: "nodes" }] },
      { text: "Done", tool: null },
    ]);
    const read = vi.fn();
    const discover = vi.fn().mockResolvedValue([
      { resource: "widgets", apiVersion: "example.com/v1", kind: "Widget", namespaced: true, verbs: ["list"] },
      { resource: "nodes", apiVersion: "v1", kind: "Node", namespaced: false, verbs: ["get"] },
    ]);
    const response = await runAiChat(request, () => ({ read, discover }));
    expect(read).not.toHaveBeenCalled();
    expect(response.reads?.slice(1).map((entry) => entry.unsupportedResource)).toEqual([
      { issue: "missingType" },
      { issue: "typeMismatch", resource: "deployments", apiVersion: "apps/v2", kind: "Deployment" },
      { issue: "invalidType", kind: "Pod" },
      { issue: "getUnsupported", apiVersion: "example.com/v1", kind: "Widget" },
      { issue: "typeMismatch", method: "pods", resource: "pods", apiVersion: "apps/v1", kind: "Pod" },
      { issue: "listUnsupported", method: "nodes", resource: "nodes" },
    ]);
    expect(JSON.stringify(response.reads)).not.toContain("private-");
  });

  it("stops awaiting a native read after cancellation without sending another model turn", async () => {
    const { prompts } = mockTurns([{ text: "", tool: logTool }]);
    const controller = new AbortController();
    const readLogs = vi.fn(() => {
      controller.abort();
      return new Promise(() => {});
    });
    await expect(runAiChat(request, () => ({ read: vi.fn(), readLogs }), controller.signal)).rejects.toBeDefined();
    expect(readLogs).toHaveBeenCalledOnce();
    expect(prompts).toHaveLength(1);
    expect(spawnMock).toHaveBeenCalledOnce();
  });

  it("does not invoke tools or launch Codex for an already cancelled request", async () => {
    const resolver = vi.fn().mockReturnValue({ read: vi.fn(), readLogs: vi.fn() });
    const controller = new AbortController();
    controller.abort();
    await expect(runAiChat(request, resolver, controller.signal)).rejects.toBeDefined();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
  });
});

describe("Claude native read flow", () => {
  it("uses only approved read callbacks and sends bounded logs and counters to Claude", async () => {
    for (const key of Object.keys(process.env)) vi.stubEnv(key, undefined);
    vi.stubEnv("ANTHROPIC_API_KEY", "example-native-key");
    vi.stubEnv("HOME", "/tmp/example-ai-test-home");
    const { prompts } = mockTurns(
      [
        { text: "", tool: logTool },
        { text: "One error", tool: null },
      ],
      "claude",
    );
    const readLogs = vi.fn().mockResolvedValue("ERROR EXAMPLE_KEY=example-sensitive\n");
    const read = vi.fn();
    await expect(
      runAiChat({ ...request, provider: "claude", model: "sonnet" }, () => ({ read, readLogs })),
    ).resolves.toMatchObject({ text: "One error", provider: "claude", reads: [{ method: "logs", status: "ok" }] });
    expect(spawnMock.mock.calls.every(([command]) => command === "claude")).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(readLogs).toHaveBeenCalledTimes(1);
    expect(prompts[1]).toContain('"errorLines":1');
    expect(prompts[1]).toContain("example-sensitive");
    const options = spawnMock.mock.calls[0][2];
    expect(options.shell).toBe(false);
    expect(options.env).toHaveProperty("ANTHROPIC_API_KEY", "example-native-key");
    expect(options.env).not.toHaveProperty("CODEX_HOME");
  });

  it("checks effort against the selected CLI before launching it and passes it through", async () => {
    vi.stubEnv("HOME", "/tmp/example-ai-test-home");
    const claude = { ...request, context: {}, provider: "claude" as const, model: "sonnet" };
    for (const reasoningEffort of ["ultra", "none"])
      await expect(runAiChat({ ...claude, reasoningEffort }, vi.fn())).rejects.toThrow("Invalid AI request");
    expect(spawnMock).not.toHaveBeenCalled();
    mockTurns([{ text: "Ready", tool: null }], "claude");
    await runAiChat({ ...claude, reasoningEffort: "max" }, vi.fn());
    const args = spawnMock.mock.calls[0][1];
    expect(args[args.indexOf("--effort") + 1]).toBe("max");
    mockTurns([{ text: "Ready", tool: null }]);
    await runAiChat({ ...request, context: {}, reasoningEffort: "ultra" }, vi.fn());
    expect(spawnMock.mock.calls[1][1]).toContain('model_reasoning_effort="ultra"');
  });
});

it("returns related resources from successful reads including names copied in environment values", async () => {
  mockTurns([
    { text: "", tool: { method: "pods", namespace: "default" } },
    { text: "worker and hidden-worker are running", tool: null },
  ]);
  const read = vi.fn().mockResolvedValue({
    items: [
      { kind: "Pod", metadata: { name: "worker", namespace: "default" } },
      {
        kind: "Pod",
        metadata: { name: "hidden-worker", namespace: "default" },
        spec: { containers: [{ env: [{ name: "VALUE", value: "hidden-worker" }] }] },
      },
    ],
  });
  const result = await runAiChat(request, () => ({ read }));
  expect(result.references).toEqual([
    { apiVersion: "v1", kind: "Pod", name: "worker", namespace: "default" },
    { apiVersion: "v1", kind: "Pod", name: "hidden-worker", namespace: "default" },
  ]);
});

it.each([
  { apiVersion: "example.com/v1", kind: "Widget", resource: "widgetrecords", namespaced: true, verbs: ["get", "list"] },
  { apiVersion: "v1", kind: "ServiceAccount", resource: "serviceaccounts", namespaced: true, verbs: ["get", "list"] },
])("preserves discovered $kind references through the complete sanitized read loop", async (definition) => {
  mockTurns([
    { text: "", tool: { method: "resources", resource: "discovery" } },
    {
      text: "",
      tool: { method: "resources", apiVersion: definition.apiVersion, kind: definition.kind, namespace: "default" },
    },
    { text: "Inspected worker", tool: null },
  ]);
  const read = vi.fn().mockResolvedValue({
    items: [
      {
        kind: definition.kind,
        apiVersion: definition.apiVersion,
        metadata: { name: "worker", namespace: "default" },
      },
    ],
  });
  const discover = vi.fn().mockResolvedValue([definition]);
  const result = await runAiChat(request, () => ({ read, discover }));
  expect(result.references).toEqual([
    { apiVersion: definition.apiVersion, kind: definition.kind, name: "worker", namespace: "default" },
  ]);
});

describe("bounded AI answer synthesis", () => {
  const tools = Array.from({ length: 6 }, (_, index) => ({
    text: "",
    tool: { method: "nodes", name: `worker-${index}` },
  }));
  it.each([
    "codex",
    "claude",
    "pi",
  ] as const)("allows [%s] to answer after six reads with no further read capability", async (provider) => {
    const { prompts, responseSchemas } = mockTurns([...tools, { text: "Six workers inspected", tool: null }], provider);
    const read = vi.fn().mockResolvedValue({ kind: "Node", status: { capacity: { cpu: "2" } } });
    const result = await runAiChat(
      {
        ...request,
        provider,
        model: provider === "claude" ? "sonnet" : provider === "pi" ? "example/deepseek-v4-flash" : request.model,
      },
      () => ({ read }),
    );
    expect(result.text).toBe("Six workers inspected");
    expect(read).toHaveBeenCalledTimes(6);
    expect(result.reads).toHaveLength(6);
    expect(prompts).toHaveLength(7);
    expect(prompts[6]).toContain("bounded read budget is exhausted");
    expect(prompts[6]).toContain("never claim to have read unavailable or withheld data");
    if (provider === "codex") expect(responseSchemas[6]).toMatchObject({ properties: { tool: { type: "null" } } });
    else expect(spawnMock.mock.calls[6][1].join(" ")).toContain('"tool":{"type":"null"}');
  });

  it.each([
    "codex",
    "claude",
    "pi",
  ] as const)("rejects a seventh [%s] tool request without executing it", async (provider) => {
    mockTurns([...tools, { text: "unsupported claim", tool: { method: "nodes", name: "worker-extra" } }], provider);
    const read = vi.fn().mockResolvedValue({ items: [] });
    await expect(
      runAiChat(
        {
          ...request,
          provider,
          model: provider === "claude" ? "sonnet" : provider === "pi" ? "example/deepseek-v4-flash" : request.model,
        },
        () => ({ read }),
      ),
    ).rejects.toThrow("maximum number of resource reads");
    expect(read).toHaveBeenCalledTimes(6);
    expect(spawnMock).toHaveBeenCalledTimes(7);
  });

  it("reuses identical successful normalized queries without duplicate native reads or progress", async () => {
    const { prompts } = mockTurns([
      { text: "", tool: { method: "pods", namespace: "default" } },
      { text: "", tool: { method: "resources", resource: "pods", namespace: "default", name: null } },
      { text: "Done", tool: null },
    ]);
    const read = vi.fn().mockResolvedValue({ items: [] });
    const activity = vi.fn();
    const result = await runAiChat(request, () => ({ read }), undefined, activity);
    expect(read).toHaveBeenCalledOnce();
    expect(result.reads).toMatchObject([{ method: "pods", status: "ok" }]);
    expect(activity.mock.calls.map(([event]) => event)).toMatchObject([
      { method: "pods", status: "reading" },
      { method: "pods", status: "ok" },
    ]);
    expect(prompts[2]).toContain("without a new read");
  });

  it("reuses the same resource query across API discovery without duplicate native reads or progress", async () => {
    const { prompts } = mockTurns([
      { text: "", tool: { method: "pods", namespace: "default" } },
      { text: "", tool: { method: "resources", resource: "discovery" } },
      { text: "", tool: { method: "pods", namespace: "default" } },
      { text: "Done", tool: null },
    ]);
    const read = vi.fn().mockResolvedValue({ items: [] });
    const discover = vi
      .fn()
      .mockResolvedValue([
        { apiVersion: "v1", kind: "Pod", resource: "pods", namespaced: true, verbs: ["get", "list"] },
      ]);
    const activity = vi.fn();
    const response = await runAiChat(request, () => ({ read, discover }), undefined, activity);
    expect(read).toHaveBeenCalledOnce();
    expect(discover).toHaveBeenCalledOnce();
    expect(response.reads).toMatchObject([
      { method: "pods", status: "ok" },
      { method: "resources", status: "ok" },
    ]);
    expect(activity).toHaveBeenCalledTimes(4);
    expect(prompts[3]).toContain("without a new read");
  });

  it("caches failed reads and confines cached evidence to one request", async () => {
    mockTurns([
      { text: "", tool: logTool },
      { text: "", tool: logTool },
      { text: "Done", tool: null },
      { text: "", tool: logTool },
      { text: "Done", tool: null },
    ]);
    const readLogs = vi.fn().mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue("error");
    const resolve = () => ({ read: vi.fn(), readLogs });
    const first = await runAiChat(request, resolve);
    expect(first.reads).toMatchObject([{ method: "logs", status: "unavailable" }]);
    await runAiChat(request, resolve);
    expect(readLogs).toHaveBeenCalledTimes(2);
  });

  it("propagates final provider failures rather than fabricating an answer", async () => {
    mockTurns([...tools, { invalid: true }]);
    const read = vi.fn().mockResolvedValue({ items: [] });
    await expect(runAiChat(request, () => ({ read }))).rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(6);
    expect(spawnMock).toHaveBeenCalledTimes(7);
  });

  it("does not launch final synthesis after cancellation during the last read", async () => {
    mockTurns(tools);
    const controller = new AbortController();
    const read = vi.fn().mockImplementation(() => {
      if (read.mock.calls.length === 6) controller.abort();
      return Promise.resolve({ items: [] });
    });
    await expect(runAiChat(request, () => ({ read }), controller.signal)).rejects.toBeDefined();
    expect(spawnMock).toHaveBeenCalledTimes(6);
    expect(read).toHaveBeenCalledTimes(6);
  });
});

describe("parallel AI reads", () => {
  it("starts independent reads together and shares an in-flight normalized query", async () => {
    mockTurns([
      { text: "", tool: [{ method: "pods" }, { method: "nodes" }, { method: "resources", resource: "pods" }] },
      { text: "Done", tool: null },
    ]);
    const pending: (() => void)[] = [];
    const read = vi.fn(() => new Promise((resolve) => pending.push(() => resolve({ items: [] }))));
    const result = runAiChat(request, () => ({ read }));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    for (const resolve of pending) resolve();
    expect((await result).reads).toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("enforces six actual attempts across batches and preserves final synthesis", async () => {
    const batch = (offset: number) => ({
      text: "",
      tool: Array.from({ length: 4 }, (_, index) => ({ method: "nodes", name: `worker-${offset + index}` })),
    });
    const { prompts } = mockTurns([batch(0), batch(4), { text: "Six reads available", tool: null }]);
    const read = vi.fn().mockResolvedValue({ items: [] });
    const result = await runAiChat(request, () => ({ read }));
    expect(result.text).toBe("Six reads available");
    expect(read).toHaveBeenCalledTimes(6);
    expect(prompts[2]).toContain("bounded read budget is exhausted");
    expect(prompts[2]).toContain("READ_LIMIT");
  });

  it("aborts underlying reads at the read deadline before final synthesis", async () => {
    mockTurns([
      { text: "", tool: { method: "pods" } },
      { text: "Unavailable", tool: null },
    ]);
    let deadline: (() => void) | undefined;
    const original = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay: number) => {
      if (delay === 20_000) deadline = callback;
      return original(callback, delay);
    }) as typeof setTimeout);
    let underlyingSignal: AbortSignal | undefined;
    const read = vi.fn((_query, signal?: AbortSignal) => {
      underlyingSignal = signal;
      return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    });
    try {
      const result = runAiChat(request, () => ({ read }));
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      expect(underlyingSignal?.aborted).toBe(false);
      deadline?.();
      await expect(result).resolves.toMatchObject({ text: "Unavailable" });
      expect(underlyingSignal?.aborted).toBe(true);
    } finally {
      timer.mockRestore();
    }
  });
});

it("measures one read latency for a batch versus four latencies for sequential requests", async () => {
  const tools = Array.from({ length: 4 }, (_, index) => ({ method: "nodes", name: `worker-${index}` }));
  let clock = 0;
  const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
  const measure = async (batched: boolean) => {
    const { prompts } = mockTurns([
      ...(batched ? [{ text: "", tool: tools }] : tools.map((tool) => ({ text: "", tool }))),
      { text: "Done", tool: null },
    ]);
    const pending: (() => void)[] = [];
    const read = vi.fn(() => new Promise((resolve) => pending.push(() => resolve({ items: [] }))));
    let elapsedMs = 0;
    const result = runAiChat(
      request,
      () => ({ read }),
      undefined,
      undefined,
      (event) => {
        elapsedMs = event.elapsedMs;
      },
    );
    for (let index = 0; index < (batched ? 1 : 4); index++) {
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(batched ? 4 : index + 1));
      clock += 100;
      for (const resolve of pending.splice(0)) resolve();
    }
    const answer = await result;
    expect(answer.timings).toEqual({ totalMs: elapsedMs, readMs: elapsedMs, modelMs: 0, rounds: prompts.length });
    return { elapsedMs, modelTurns: prompts.length };
  };
  try {
    expect(await measure(true)).toEqual({ elapsedMs: 100, modelTurns: 2 });
    expect(await measure(false)).toEqual({ elapsedMs: 400, modelTurns: 5 });
  } finally {
    now.mockRestore();
  }
});

describe("Pi native read flow", () => {
  it("uses extension-owned reads with a qualified configured model and isolated CLI environment", async () => {
    vi.stubEnv("PI_CODING_AGENT_DIR", "/tmp/example-missing-pi-config");
    vi.stubEnv("NODE_OPTIONS", "example-untrusted-option");
    const { prompts } = mockTurns(
      [
        { text: "", tool: logTool },
        { text: "Ready", tool: null },
      ],
      "pi",
    );
    const readLogs = vi.fn().mockResolvedValue("ERROR example issue\n");
    const result = await runAiChat(
      { ...request, provider: "pi", model: "example/glm-5-3", reasoningEffort: "high" },
      () => ({ read: vi.fn(), readLogs }),
    );
    expect(result).toMatchObject({ text: "Ready", provider: "pi", reads: [{ method: "logs", status: "ok" }] });
    expect(readLogs).toHaveBeenCalledOnce();
    expect(prompts[1]).toContain('"errorLines":1');
    expect(spawnMock.mock.calls.every(([command]) => command === "pi")).toBe(true);
    const [, args, options] = spawnMock.mock.calls[0];
    expect(args).toContain("example/glm-5-3");
    expect(args).toContain("high");
    expect(options.env).not.toHaveProperty("NODE_OPTIONS");
    expect(options.env.PI_CODING_AGENT_DIR).toBe(`${options.cwd}/pi-agent`);
    expect(options.shell).toBe(false);
  });

  it("does not start Pi after cancellation or with invalid effort", async () => {
    const controller = new AbortController();
    controller.abort();
    const pi = { ...request, provider: "pi" as const, model: "example/deepseek-v4-flash" };
    await expect(runAiChat(pi, vi.fn(), controller.signal)).rejects.toBeDefined();
    await expect(runAiChat({ ...pi, reasoningEffort: "ultra" }, vi.fn())).rejects.toThrow("Invalid AI request");
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe("AI dashboard flow", () => {
  it("reports a failed widget once across parallel and later duplicate reads", async () => {
    const tool = { method: "dashboard", name: "status" };
    const { prompts } = mockTurns([
      { tool: [tool, tool], text: "" },
      { tool, text: "" },
      { tool: null, text: "Unavailable" },
    ]);
    const read = vi.fn().mockRejectedValue(new Error("private widget details"));
    const activity = vi.fn();
    const result = await runAiChat({ ...request, context: {} }, vi.fn(), undefined, activity, undefined, {
      widgets: [{ id: "status", title: "Status", url: "https://example.com/status" }],
      read,
    });
    expect(read).toHaveBeenCalledOnce();
    expect(activity).toHaveBeenCalledTimes(2);
    expect(result.reads).toMatchObject([{ method: "dashboard", status: "unavailable" }]);
    expect(prompts[2].match(/READ_UNAVAILABLE/g)).toHaveLength(3);
    expect(prompts[2]).not.toContain("private widget details");
  });

  it.each([
    "codex",
    "claude",
    "pi",
  ] as const)("reads configured widgets without a cluster through %s", async (provider) => {
    const { prompts } = mockTurns(
      [
        { tool: { method: "dashboard", name: "status" }, text: "" },
        { tool: null, text: "The service is healthy" },
      ],
      provider,
    );
    const read = vi.fn().mockResolvedValue({ text: "Healthy", source: "untrusted visible widget text" });
    const resolveCluster = vi.fn();
    const result = await runAiChat(
      {
        ...request,
        provider,
        model: provider === "claude" ? "sonnet" : provider === "pi" ? "example/model" : request.model,
        context: { screen: "/extension/freelens-power/dashboard" },
      },
      resolveCluster,
      undefined,
      undefined,
      undefined,
      {
        widgets: [{ id: "status", title: "Status", url: "https://example.com/status" }],
        read,
      },
    );
    expect(resolveCluster).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith("status", undefined);
    expect(prompts[0]).toContain("https://example.com/status");
    expect(prompts[1]).toContain("Healthy");
    expect(result.reads).toMatchObject([{ method: "dashboard", status: "ok" }]);
  });
  it.each([
    { method: "dashboard", name: "unknown" },
    { method: "dashboard", name: "status", resource: "https://example.com/other" },
  ])("rejects unknown widgets and extra read arguments", async (tool) => {
    mockTurns([
      { tool, text: "" },
      { tool: null, text: "Unavailable" },
    ]);
    const read = vi.fn();
    const result = await runAiChat({ ...request, context: {} }, vi.fn(), undefined, undefined, undefined, {
      widgets: [{ id: "status", title: "Status", url: "https://example.com/status" }],
      read,
    });
    expect(read).not.toHaveBeenCalled();
    expect(result.reads).toMatchObject([{ method: "dashboard", status: "unavailable" }]);
  });
});

describe("targeted cluster evidence", () => {
  it("adds workspace guidance outside the user prompt limit for the appropriate workspace", async () => {
    const { prompts } = mockTurns([
      { tool: null, text: "Done" },
      { tool: null, text: "Done" },
    ]);
    const systemPrompt = "a".repeat(20000);
    const resolve = () => ({ read: vi.fn() });
    await runAiChat({ ...request, workspace: "power-logs", systemPrompt }, resolve);
    expect(prompts[0]).toContain("read-only pods and logs tools");
    expect(prompts[0]).toContain("Draft queries only: never execute them, call a SQL execution tool");
    await runAiChat({ ...request, workspace: "dashboard", systemPrompt }, resolve);
    expect(prompts[1]).not.toContain("configured Dashboard widgets");
    await expect(
      runAiChat({ ...request, workspace: "power-logs", systemPrompt: systemPrompt + "a" }, resolve),
    ).rejects.toThrow("Invalid AI request");
  });

  it.each(["codex", "claude", "pi"])("reads all log variants independently via %s", async (provider) => {
    const logs = { method: "logs", ref: "pod-1", container: "worker" };
    const { prompts } = mockTurns(
      [
        { tool: { method: "pods", namespace: "default", labelSelector: "app=web" }, text: "" },
        {
          tool: [logs, { ...logs, previous: true }, { ...logs, container: "sidecar" }, { ...logs, previous: false }],
          text: "",
        },
        { tool: null, text: "Done" },
      ],
      provider,
    );
    const read = vi.fn().mockResolvedValue({
      items: [
        {
          metadata: { name: "web-1", namespace: "default" },
          spec: { containers: [{ name: "worker" }, { name: "sidecar" }], initContainers: [{ name: "setup" }] },
        },
      ],
    });
    const readLogs = vi.fn().mockResolvedValue("line");
    const result = await runAiChat(
      {
        ...request,
        provider: provider as AiChatRequest["provider"],
        model: provider === "claude" ? "sonnet" : provider === "pi" ? "example/model" : "example",
      },
      () => ({ read, readLogs }),
    );
    expect(read.mock.calls[0][0]).toMatchObject({ labelSelector: "app=web", namespace: "default" });
    expect(prompts[1]).toContain('"containerNames":["worker","sidecar","setup"]');
    expect(readLogs.mock.calls.map(([{ query }]) => [query.container, query.previous])).toEqual([
      ["worker", undefined],
      ["worker", true],
      ["sidecar", undefined],
    ]);
    expect(result.reads?.length).toBe(4);
  });

  it("binds opaque continuation handles to filters and preserves refs across pages", async () => {
    const pods = { method: "pods", namespace: "default", fieldSelector: "status.phase=Running" };
    const { prompts } = mockTurns([
      { tool: pods, text: "" },
      {
        tool: [
          { ...pods, page: "page-1", namespace: "other" },
          { ...pods, page: "page-1" },
        ],
        text: "",
      },
      { tool: { method: "logs", ref: "pod-201" }, text: "" },
      { tool: null, text: "Inspected default/example-200" },
    ]);
    const pod = (i: number) => ({ metadata: { name: `example-${i}`, namespace: "default" } });
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        metadata: { continue: "opaque-native-token" },
        items: Array.from({ length: 200 }, (_, i) => pod(i)),
      })
      .mockResolvedValueOnce({ items: [pod(200)] });
    const readLogs = vi.fn().mockResolvedValue("ok");
    const response = await runAiChat(request, () => ({ read, readLogs }));
    expect(response.references).toEqual([{ apiVersion: "v1", kind: "Pod", namespace: "default", name: "example-200" }]);
    expect(prompts[1]).toContain('"nextPage":"page-1"');
    expect(prompts[2]).toContain("INVALID_PAGE");
    expect(prompts.join("")).not.toContain("opaque-native-token");
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1][0]).toMatchObject({ fieldSelector: pods.fieldSelector, continue: "opaque-native-token" });
    expect(readLogs.mock.calls[0][0].path).toBe("/api/v1/namespaces/default/pods/example-200/log");
  });

  it("distinguishes namespace denial, stale names and invalid container choices without returning response bodies", async () => {
    const { prompts } = mockTurns([
      { tool: { method: "pods" }, text: "" },
      { tool: { method: "pods", name: "missing", namespace: "default" }, text: "" },
      { tool: logTool, text: "" },
      { tool: { ...logTool, container: "worker" }, text: "" },
      { tool: null, text: "Done" },
    ]);
    const read = vi
      .fn()
      .mockRejectedValueOnce({ code: 403, message: "private-detail" })
      .mockRejectedValueOnce({ error: { code: 404, message: "private-detail" } });
    const readLogs = vi
      .fn()
      .mockRejectedValueOnce({ code: 400, message: "private-detail" })
      .mockResolvedValueOnce("recovered");
    await runAiChat(request, () => ({ read, readLogs }));
    expect(prompts[1]).toContain("FORBIDDEN:");
    expect(prompts[2]).toContain("NOT_FOUND:");
    expect(prompts[3]).toContain("LOG_BAD_REQUEST:");
    expect(prompts[4]).toContain("recovered");
    expect(prompts.join("")).not.toContain("private-detail");
  });
});

describe("bounded AI diagnostics", () => {
  const name = "worker-pod";
  const namespace = "default";
  const pod = {
    metadata: { name, namespace, uid: "original" },
    spec: { containers: [{ name: "worker" }] },
    status: {
      containerStatuses: [
        {
          name: "worker",
          ready: false,
          restartCount: 3,
          state: { waiting: { reason: "CrashLoopBackOff" } },
          lastState: { terminated: { reason: "Error", exitCode: 42 } },
        },
      ],
    },
  };

  it("reports evidence and timing in two model turns for a crash with a denied event list", async () => {
    const { prompts } = mockTurns([
      { tool: { method: "diagnose", namespace, name, sinceSeconds: 300 }, text: "" },
      { tool: null, text: "Done" },
    ]);
    const read = vi.fn(async (query) => {
      if (query.resource === "events") throw { code: 403 };
      return pod;
    });
    const readLogs = vi.fn(async ({ query }) => (query.previous ? "ERROR before" : "2026-01-01T12:10:00Z now"));
    const result = await runAiChat(request, () => ({ read, readLogs }));
    expect(prompts).toHaveLength(2);
    const diagnostics = JSON.parse(prompts[1].split("\nTool result: ")[1].split("\n")[0]);
    expect(diagnostics).toMatchObject({
      container: "worker",
      partial: true,
      previous: { errorLines: 1 },
      current: { sinceSeconds: 300, lines: ["now"] },
      events: { error: expect.stringMatching(/^FORBIDDEN/) },
    });
    expect(result.timings).toMatchObject({
      rounds: 2,
      totalMs: expect.any(Number),
      modelMs: expect.any(Number),
      readMs: expect.any(Number),
    });
    expect(result.reads).toHaveLength(4);
    expect(new Set(result.reads?.map((r) => r.readId)).size).toBe(4);
    expect(result.reads).toContainEqual(
      expect.objectContaining({
        method: "logs",
        namespace,
        name,
        container: "worker",
        previous: false,
        sinceSeconds: 300,
        sampledNonemptyLines: 1,
        durationMs: expect.any(Number),
      }),
    );
    expect(result.reads).toContainEqual(
      expect.objectContaining({ method: "logs", previous: true, sampledNonemptyLines: 1 }),
    );
    expect(prompts[1]).not.toContain('"uid":"original"');
  });

  it("rejects a recreated pod before reporting a successful diagnosis read or requesting logs", async () => {
    const { prompts } = mockTurns([
      { tool: { method: "pods", namespace }, text: "" },
      { tool: { method: "diagnose", ref: "pod-1" }, text: "" },
      { tool: null, text: "Done" },
    ]);
    const read = vi
      .fn()
      .mockResolvedValueOnce({ items: [pod] })
      .mockResolvedValue({ ...pod, metadata: { namespace, name, uid: "replacement" } });
    const readLogs = vi.fn();
    const result = await runAiChat(request, () => ({ read, readLogs }));
    expect(readLogs).not.toHaveBeenCalled();
    expect(result.reads?.slice(1)).toMatchObject([
      { method: "pods", namespace, name, reason: "POD_CHANGED", status: "unavailable" },
    ]);
    expect(prompts.at(-1)).toContain("POD_CHANGED");
  });

  it.each([
    { ref: "pod-1" },
    { namespace, name },
  ])("discards logs when a listed pod is recreated using %j", async (target) => {
    const { prompts } = mockTurns([
      { tool: { method: "pods", namespace }, text: "" },
      { tool: { method: "logs", ...target }, text: "" },
      { tool: null, text: "Done" },
    ]);
    const read = vi
      .fn()
      .mockResolvedValueOnce({ items: [pod] })
      .mockResolvedValueOnce({ metadata: { namespace, name, uid: "other" } });
    const result = await runAiChat(request, () => ({ read, readLogs: async () => "wrong-instance-log" }));
    expect(result.reads?.at(-1)).toMatchObject({ method: "logs", reason: "POD_CHANGED", status: "unavailable" });
    expect(prompts.at(-1)).toContain("POD_CHANGED");
    expect(prompts.join("")).not.toContain("wrong-instance-log");
  });

  it("checks a listed pod by exact name when RBAC permits listing and logs but denies get", async () => {
    const { prompts } = mockTurns([
      { tool: { method: "pods", namespace }, text: "" },
      { tool: { method: "logs", ref: "pod-1" }, text: "" },
      { tool: null, text: "Done" },
    ]);
    const read = vi
      .fn()
      .mockResolvedValueOnce({ items: [pod] })
      .mockRejectedValueOnce({ code: 403 })
      .mockResolvedValueOnce({ items: [pod] });
    await runAiChat(request, () => ({ read, readLogs: async () => "authorized log" }));
    expect(read.mock.calls[2][0]).toMatchObject({ namespace, fieldSelector: "metadata.name=worker-pod" });
    expect(prompts[2]).toContain("authorized log");
  });

  it("rejects known ambiguous requests without consuming a cluster log permit", async () => {
    const { prompts } = mockTurns([
      { tool: { method: "pods", namespace }, text: "" },
      { tool: { method: "logs", ref: "pod-1" }, text: "" },
      { tool: { method: "logs", ref: "pod-1", container: "worker" }, text: "" },
      { tool: null, text: "Done" },
    ]);
    const read = vi
      .fn()
      .mockResolvedValueOnce({ items: [{ ...pod, spec: { containers: [{ name: "worker" }, { name: "sidecar" }] } }] })
      .mockResolvedValueOnce(pod);
    const readLogs = vi.fn(async () => "recovered");
    await runAiChat(request, () => ({ read, readLogs }));
    expect(readLogs).toHaveBeenCalledOnce();
    expect(prompts[2]).toContain("LOG_BAD_REQUEST");
    expect(prompts[3]).toContain("recovered");
  });

  it("keeps log windows separate in the cache and rejects periods on unrelated tools", async () => {
    const tool = { method: "logs", namespace, name };
    const { prompts } = mockTurns([
      {
        tool: [
          { ...tool, sinceSeconds: 300 },
          { ...tool, sinceSeconds: 900 },
          { ...tool, sinceSeconds: 300 },
          { method: "pods", sinceSeconds: 300 },
        ],
        text: "",
      },
      { tool: null, text: "Done" },
    ]);
    const readLogs = vi.fn(async () => "ok");
    const read = vi.fn();
    await runAiChat(request, () => ({ read, readLogs }));
    expect(readLogs).toHaveBeenCalledTimes(2);
    expect(read).not.toHaveBeenCalled();
    expect(prompts[1]).toContain("INVALID_QUERY");
  });
});
