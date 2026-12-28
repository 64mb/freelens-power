import { describe, expect, it, vi } from "vitest";
import { runAiDiagnostics } from "./ai-diagnostics";
import { createAiReader } from "./ai-reader";
import { summarizeAiResource } from "./ai-resources";

const namespace = "default";
const name = "web";
const request = { namespace, name };
const owner = (kind: string, name: string, uid: string) => ({
  kind,
  name,
  uid,
  controller: true,
  apiVersion: "apps/v1",
});

describe("AI diagnostics", () => {
  it("targets a crashing init container and keeps the remaining evidence when previous logs fail", async () => {
    const data = {
      kind: "Pod",
      metadata: { ...request, uid: "pod-id" },
      status: {
        initContainerStatuses: [
          {
            name: "init",
            state: { waiting: { reason: "CrashLoopBackOff" } },
            lastState: { terminated: { reason: "OOMKilled", exitCode: 137 } },
            restartCount: 3,
          },
        ],
        containerStatuses: [{ name: "app", restartCount: 0 }],
      },
    };
    const read = vi
      .fn()
      .mockResolvedValueOnce({ data, result: summarizeAiResource(data) })
      .mockResolvedValueOnce({ result: { error: "unavailable" } })
      .mockResolvedValueOnce({ result: { errorLines: 2 } })
      .mockResolvedValueOnce({ result: { items: [{ reason: "BackOff" }] } });
    const result = await runAiDiagnostics({ method: "diagnose", ...request, sinceSeconds: 300 }, read);
    expect(read.mock.calls).toEqual([
      [{ method: "pods", ...request }],
      [{ method: "logs", ...request, container: "init", previous: true }, "pod-id"],
      [{ method: "logs", ...request, container: "init", sinceSeconds: 300 }, "pod-id"],
      [
        {
          method: "resources",
          resource: "events",
          namespace,
          fieldSelector: "involvedObject.kind=Pod,involvedObject.name=web,involvedObject.uid=pod-id",
        },
      ],
    ]);
    expect(result).toMatchObject({
      partial: true,
      pod: { containers: [{ lastTermination: { reason: "OOMKilled", exitCode: 137 } }, { name: "app" }] },
      previous: { error: "unavailable" },
      current: { errorLines: 2 },
      events: { items: [{ reason: "BackOff" }] },
    });
  });

  it("honors the selected container and skips previous logs when it has never restarted", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        result: {
          containers: [
            { name: "other", restartCount: 4 },
            { name: "app", restartCount: 0 },
          ],
        },
      })
      .mockResolvedValue({ result: {} });
    await runAiDiagnostics({ method: "diagnose", ...request, container: "app" }, read);
    expect(read).toHaveBeenCalledTimes(3);
    expect(read.mock.calls[1][0]).toMatchObject({ method: "logs", container: "app", sinceSeconds: 900 });
  });

  it("uses the first spec container before pod statuses are available", async () => {
    const pod = {
      metadata: { ...request, uid: "pod-id" },
      spec: { containers: [{ name: "app" }, { name: "sidecar" }] },
    };
    const readLogs = vi.fn().mockResolvedValue("ready");
    const reader = createAiReader(
      { read: async ({ kind }) => (kind === "Pod" ? pod : { items: [] }), readLogs },
      undefined,
      undefined,
      undefined,
      vi.fn(),
    );
    const { result } = await reader.read({ method: "diagnose", ...request });
    expect(result).toMatchObject({ container: "app", current: { lines: ["ready"] } });
    expect(readLogs).toHaveBeenCalledTimes(1);
    expect(readLogs.mock.calls[0][0].query).toMatchObject({ container: "app", sinceSeconds: 900 });
  });

  it("scopes both replica lists to a Deployment selector with only matchExpressions", async () => {
    const matchExpressions = [
      { key: "tier", operator: "In", values: ["web", "api"] },
      { key: "stage", operator: "NotIn", values: ["test"] },
      { key: "active", operator: "Exists" },
      { key: "disabled", operator: "DoesNotExist" },
    ];
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        metadata: { ...request, uid: "app-id" },
        spec: { selector: { matchExpressions }, template: { spec: { containers: [{ name: "app" }] } } },
      })
      .mockResolvedValue({ items: [] });
    const reader = createAiReader({ read }, undefined, undefined, undefined, vi.fn());
    const { result } = await reader.read({ method: "compare", ...request });
    expect(result).toMatchObject({ deployment: name, matchedPods: 0 });
    const labelSelector = "tier in (web,api),stage notin (test),active,!disabled";
    expect(read.mock.calls.slice(1).map(([query]) => query)).toMatchObject([
      { kind: "ReplicaSet", namespace, labelSelector },
      { kind: "Pod", namespace, labelSelector },
    ]);
  });

  it("reads at most three live replicas, checking both controller UIDs even with overlapping labels", async () => {
    const pod = (name: string, uid = "rs-id") => ({
      metadata: { namespace, name, uid: `${name}-id`, ownerReferences: [owner("ReplicaSet", "rs", uid)] },
    });
    const sets = [
      { metadata: { namespace, name: "rs", uid: "rs-id", ownerReferences: [owner("Deployment", name, "app-id")] } },
      {
        metadata: { namespace, name: "rs", uid: "old-id", ownerReferences: [owner("Deployment", name, "replaced-id")] },
      },
    ];
    const items = [
      { ...pod("evicted"), status: { phase: "Failed" } },
      { ...pod("finished"), status: { phase: "Succeeded" } },
      pod("old", "old-id"),
      pod("foreign", "unrelated"),
      ...["one", "two", "three", "four"].map((n) => pod(n)),
    ];
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          metadata: { ...request, uid: "app-id" },
          spec: { selector: { matchLabels: { app: name } }, template: { spec: { containers: [{ name: "app" }] } } },
        },
        result: {},
      })
      .mockResolvedValueOnce({ data: { items: sets }, result: {} })
      .mockResolvedValueOnce({ data: { items }, result: {} })
      .mockResolvedValueOnce({ result: { error: "FORBIDDEN" } })
      .mockResolvedValue({ data: "raw-log", result: { warningLines: 3 } });
    const result = await runAiDiagnostics({ method: "compare", ...request }, read);
    expect(read.mock.calls.slice(1, 3)).toEqual([
      [{ method: "resources", resource: "replicasets", namespace, labelSelector: "app=web" }],
      [{ method: "pods", namespace, labelSelector: "app=web" }],
    ]);
    expect(read.mock.calls.slice(3)).toEqual(
      ["one", "two", "three"].map((name) => [
        { method: "logs", namespace, name, container: "app", sinceSeconds: 900 },
        `${name}-id`,
      ]),
    );
    expect(result).toMatchObject({
      partial: true,
      truncated: true,
      matchedPods: 4,
      replicas: [
        { name: "one", logs: { error: "FORBIDDEN" } },
        { name: "two", logs: { warningLines: 3 } },
        { name: "three", logs: { warningLines: 3 } },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("raw-log");
  });

  it("reserves the log budget for running replicas with the selected container during a rollout", async () => {
    const pod = (name: string, phase: string, nodeName?: string, container = "app") => ({
      metadata: { namespace, name, uid: name, ownerReferences: [owner("ReplicaSet", "rs", "rs-id")] },
      status: { phase },
      spec: { nodeName, containers: [{ name: container }] },
    });
    const items = [
      ...["a", "b", "c"].map((name) => pod(name, "Pending")),
      pod("starting", "Pending", "node"),
      pod("old", "Running", "node", "retired"),
      pod("unknown", "Unknown", "node"),
      pod("one", "Running", "node"),
      pod("two", "Running", "node"),
    ];
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        data: { metadata: { ...request, uid: "app-id" }, spec: { selector: { matchLabels: { app: name } } } },
        result: {},
      })
      .mockResolvedValueOnce({
        data: {
          items: [
            {
              metadata: { namespace, name: "rs", uid: "rs-id", ownerReferences: [owner("Deployment", name, "app-id")] },
            },
          ],
        },
        result: {},
      })
      .mockResolvedValueOnce({ data: { items }, result: {} })
      .mockResolvedValue({ result: { lines: ["ready"] } });
    const result = await runAiDiagnostics({ method: "compare", ...request, container: "app" }, read);
    expect(read.mock.calls.slice(3).map(([query]) => query.name)).toEqual(["one", "two", "starting"]);
    expect(result).toMatchObject({ matchedPods: 8, truncated: true, partial: true });
  });

  it("rejects broad and malformed targets before reading", async () => {
    const read = vi.fn();
    for (const invalid of [
      { name: "" },
      { namespace: "" },
      { labelSelector: "app=other" },
      { container: "../other" },
      { page: "page-1" },
      { previous: true },
    ]) {
      await expect(runAiDiagnostics({ method: "compare", ...request, ...invalid }, read)).rejects.toThrow();
    }
    expect(read).not.toHaveBeenCalled();
  });
});
