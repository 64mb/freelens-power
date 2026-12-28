import { describe, expect, it, vi } from "vitest";
import { discoverAiResources, sanitizeAiDiscovery } from "./ai-discovery";

describe("AI API discovery", () => {
  it("returns only validated readable descriptors and rejects subresources", () => {
    expect(
      sanitizeAiDiscovery(
        {
          resources: [
            {
              name: "examples",
              kind: "Example",
              namespaced: true,
              verbs: ["get", "list", "create"],
              extra: "example-sensitive",
            },
            { name: "pods/exec", kind: "Pod", namespaced: true, verbs: ["get"] },
            { name: "pod/proxy", kind: "Pod", namespaced: true, verbs: ["get"] },
            { name: "writeonly", kind: "Example", namespaced: true, verbs: ["create"] },
          ],
        },
        "example.com/v1",
      ),
    ).toEqual([
      { apiVersion: "example.com/v1", resource: "examples", kind: "Example", namespaced: true, verbs: ["get", "list"] },
    ]);
  });

  it("generates bounded GET paths locally and never follows returned URLs", async () => {
    const get = vi.fn(async (path: string) => {
      if (path === "/api") return { versions: ["v1", "../secrets"] };
      if (path === "/apis")
        return {
          groups: [
            { name: "example.com", versions: [{ version: "v1", groupVersion: "https://example.com" }] },
            { name: "../secrets", versions: [{ version: "v1" }] },
          ],
        };
      return { resources: [{ name: "examples", kind: "Example", namespaced: true, verbs: ["list"] }] };
    });
    const result = await discoverAiResources(get);
    expect(get.mock.calls.map(([path]) => path).sort()).toEqual(
      ["/api", "/apis", "/api/v1", "/apis/example.com/v1"].sort(),
    );
    expect(result).toHaveLength(2);
    expect(result[1].apiVersion).toBe("example.com/v1");
  });

  it.each([
    ["/api", "apps/v1"],
    ["/apis", "v1"],
  ])("uses the remaining root when %s fails", async (failed, expected) => {
    const result = await discoverAiResources(async (path) => {
      if (path === failed) throw new Error("Forbidden");
      if (path === "/api") return { versions: ["v1"] };
      if (path === "/apis") return { groups: [{ name: "apps", versions: [{ version: "v1" }] }] };
      return { resources: [{ name: "examples", kind: "Example", namespaced: true, verbs: ["list"] }] };
    });
    expect(result.map((entry) => entry.apiVersion)).toEqual([expected]);
  });

  it("reports failure when neither root can be read", async () => {
    await expect(
      discoverAiResources(async () => {
        throw new Error("Forbidden");
      }),
    ).rejects.toThrow("READ_UNAVAILABLE");
  });

  it.each(["roots", "versions"])("reports a sanitized denial when all %s fail", async (stage) => {
    await expect(
      discoverAiResources(async (path) => {
        if (stage === "versions") {
          if (path === "/api") return { versions: ["v1"] };
          if (path === "/apis") return { groups: [] };
        }
        throw { error: { code: 403, message: "private-detail" } };
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.not.stringContaining("private-detail") });
  });

  it("uses readable versions even if one version fails", async () => {
    const resources = await discoverAiResources(async (path) => {
      if (path === "/api") return { versions: ["v1"] };
      if (path === "/apis") return { groups: [{ name: "apps", versions: [{ version: "v1" }] }] };
      if (path === "/apis/apps/v1") throw { code: 403 };
      return { resources: [{ name: "pods", kind: "Pod", namespaced: true, verbs: ["list"] }] };
    });
    expect(resources.map((entry) => entry.resource)).toEqual(["pods"]);
  });

  it("prioritizes the preferred version of each group within the request limit", async () => {
    const groups = Array.from({ length: 30 }, (_, index) => ({
      name: `group-${index}`,
      preferredVersion: { version: "v2" },
      versions: [{ version: "v1" }, { version: "v2" }],
    }));
    const get = vi.fn(async (path: string) => {
      if (path === "/api") return { versions: ["v1"] };
      if (path === "/apis") return { groups };
      return { resources: [] };
    });
    await discoverAiResources(get);
    const paths = get.mock.calls.map(([path]) => path);
    expect(paths).toHaveLength(42);
    expect(paths.slice(3, 33)).toEqual(groups.map(({ name }) => `/apis/${name}/v2`));
    expect(new Set(paths).size).toBe(paths.length);
  });

  it.each(["/apis", "/api/v1"])("propagates cancellation during %s", async (stop) => {
    const controller = new AbortController();
    const get = vi.fn(async (path: string) => {
      if (path === stop) {
        controller.abort();
        throw new Error("Cancelled");
      }
      if (path === "/api") return { versions: ["v1"] };
      return { groups: [{ name: "apps", versions: [{ version: "v1" }] }] };
    });
    await expect(discoverAiResources(get, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(get).not.toHaveBeenCalledWith("/apis/apps/v1");
  });
});

it("reports Kubernetes failure responses returned directly by discovery", async () => {
  await expect(
    discoverAiResources(async () => ({ kind: "Status", status: "Failure", code: 403, message: "private-detail" })),
  ).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.not.stringContaining("private-detail") });
});
