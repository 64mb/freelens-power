import { AiReadError, nativeReadError } from "./ai-read-errors";

import type { AiDiscoveredResource } from "./ai-resources";

type JsonObject = Record<string, unknown>;
function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}
const group = /^[a-z0-9][a-z0-9.-]{0,200}$/;
const version = /^v[0-9]+(?:(?:alpha|beta)[0-9]+)?$/;

export function sanitizeAiDiscovery(value: unknown, apiVersion: string): AiDiscoveredResource[] {
  const resources = object(value).resources;
  if (!Array.isArray(resources)) return [];
  return resources.slice(0, 300).flatMap((entry) => {
    const item = object(entry);
    if (
      typeof item.name !== "string" ||
      !/^[a-z][a-z0-9-]{0,100}$/.test(item.name) ||
      typeof item.kind !== "string" ||
      !/^[A-Z][A-Za-z0-9]{0,100}$/.test(item.kind) ||
      typeof item.namespaced !== "boolean" ||
      !Array.isArray(item.verbs)
    )
      return [];
    const verbs = (["get", "list"] as const).filter((verb) => (item.verbs as unknown[]).includes(verb));
    return verbs.length
      ? [{ apiVersion, kind: item.kind, resource: item.name, namespaced: item.namespaced, verbs }]
      : [];
  });
}

// discovery requests are generated locally and cannot include model-supplied URLs or subresources
export async function discoverAiResources(
  get: (path: string) => Promise<unknown>,
  signal?: AbortSignal,
): Promise<AiDiscoveredResource[]> {
  signal?.throwIfAborted();
  const failures: AiReadError[] = [];
  const failure = () =>
    failures.length && failures.every((item) => item.code === failures[0].code)
      ? failures[0]
      : new AiReadError("READ_UNAVAILABLE");
  const read = async (path: string) => {
    signal?.throwIfAborted();
    try {
      const response = object(await get(path));
      if (response.kind === "Status" && response.status === "Failure") throw nativeReadError(response);
      return response;
    } catch (error) {
      signal?.throwIfAborted();
      failures.push(nativeReadError(error));
      return {};
    }
  };
  const [core, apiGroups] = await Promise.all([read("/api"), read("/apis")]);
  signal?.throwIfAborted();
  const coreVersions = core.versions;
  const groups = apiGroups.groups;
  if (!Array.isArray(coreVersions) && !Array.isArray(groups)) throw failure();
  const paths = new Map<string, string>();
  const alternatives = new Map<string, string>();
  if (Array.isArray(coreVersions))
    for (const item of coreVersions.slice(0, 40)) {
      if (typeof item === "string" && version.test(item)) (paths.size ? alternatives : paths).set(`/api/${item}`, item);
    }
  if (Array.isArray(groups))
    for (const value of groups.slice(0, 100)) {
      const item = object(value);
      if (typeof item.name !== "string" || !group.test(item.name)) continue;
      const versions = Array.isArray(item.versions) ? item.versions : [];
      const names = new Set<string>();
      for (const entry of [item.preferredVersion, ...versions.slice(0, 5)]) {
        const name = object(entry).version;
        if (typeof name === "string" && version.test(name)) names.add(name);
        if (names.size === 5) break;
      }
      let first = true;
      for (const name of names) {
        (first ? paths : alternatives).set(`/apis/${item.name}/${name}`, `${item.name}/${name}`);
        first = false;
      }
    }
  // reserve the first pass for one version per group before spending the remaining request budget
  for (const [path, apiVersion] of alternatives) paths.set(path, apiVersion);
  const result: AiDiscoveredResource[] = [];
  const bounded = [...paths.entries()].slice(0, 40);
  if (bounded.length === 0 && failures.length) throw failure();
  failures.length = 0;
  let hasResourceList = false;
  for (let index = 0; index < bounded.length; index += 4) {
    signal?.throwIfAborted();
    const batch = await Promise.all(
      bounded.slice(index, index + 4).map(async ([path, apiVersion]) => {
        const response = await read(path);
        if (Array.isArray(response.resources)) hasResourceList = true;
        return sanitizeAiDiscovery(response, apiVersion);
      }),
    );
    result.push(...batch.flat());
  }
  signal?.throwIfAborted();
  if (bounded.length && !hasResourceList) throw failure();
  return result.slice(0, 1000);
}
