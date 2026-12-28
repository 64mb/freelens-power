import { aiLogQuery } from "./ai-logs";
import { AiReadError } from "./ai-read-errors";

import type { AiReadRequest } from "./ai-resources";

type Read = (leaf: AiReadRequest, expectedUid?: string) => Promise<{ result: unknown; data?: unknown }>;
type Fields = Record<string, unknown>;

function fields(input: unknown): Fields {
  return input && typeof input === "object" ? (input as Fields) : {};
}

function entries(input: unknown) {
  return Array.isArray(input) ? input.slice(0, 200).map(fields) : [];
}

function controller(item: Fields, kind: string) {
  return entries(fields(item.metadata).ownerReferences).find(
    (owner) => owner.controller === true && owner.kind === kind && owner.apiVersion === "apps/v1",
  );
}

function targetContainer(pod: Fields) {
  const containers = entries(pod.containers);
  return (
    containers.find((item) => item.reason === "CrashLoopBackOff") ??
    containers.find((item) => item.ready === false && Number(item.restartCount) > 0) ??
    containers.find((item) => Number(item.restartCount) > 0) ??
    containers.find((item) => !item.type)
  );
}

function deploymentSelector(selector: Fields) {
  const terms = Object.entries(fields(selector.matchLabels)).map(([key, value]) => `${key}=${value}`);
  for (const { key, operator, values } of entries(selector.matchExpressions)) {
    if (typeof key !== "string" || !key) throw new AiReadError("INVALID_QUERY");
    if (operator === "Exists") terms.push(key);
    else if (operator === "DoesNotExist") terms.push(`!${key}`);
    else if ((operator === "In" || operator === "NotIn") && Array.isArray(values) && values.length)
      terms.push(`${key} ${operator === "In" ? "in" : "notin"} (${values.join(",")})`);
    else throw new AiReadError("INVALID_QUERY");
  }
  if (!terms.length) throw new AiReadError("INVALID_QUERY");
  return terms.join(",");
}

export async function runAiDiagnostics(request: AiReadRequest, read: Read) {
  const { namespace, name } = request;
  if (request.previous === true || (request.method === "compare" && request.ref != null))
    throw new AiReadError("INVALID_QUERY");
  aiLogQuery({ ...request, method: "logs" });
  const sinceSeconds = request.sinceSeconds ?? 900;
  if (request.method === "diagnose") {
    const { result, data } = await read({ method: "pods", namespace, name });
    const pod = fields(result);
    if (pod.error) return result;
    const metadata = fields(fields(data).metadata);
    if (
      (metadata.name && metadata.name !== name) ||
      (metadata.namespace && metadata.namespace !== namespace) ||
      (fields(data).kind && fields(data).kind !== "Pod")
    )
      return { error: "Cannot verify Pod identity" };
    const uid = typeof metadata.uid === "string" && metadata.uid ? metadata.uid : undefined;
    const fieldSelector = `involvedObject.kind=Pod,involvedObject.name=${name}${uid ? `,involvedObject.uid=${uid}` : ""}`;
    const target = request.container
      ? entries(pod.containers).find((item) => item.name === request.container)
      : targetContainer(pod);
    const targetName = target?.name ?? entries(fields(fields(data).spec).containers)[0]?.name;
    const container = request.container ?? (typeof targetName === "string" ? targetName : null);
    const logs = { method: "logs", namespace, name, container } as const;
    const restarted =
      target?.reason === "CrashLoopBackOff" || Number(target?.restartCount) > 0 || target?.lastTermination;
    const [previous, current, events] = await Promise.all([
      restarted ? read({ ...logs, previous: true }, uid) : undefined,
      read({ ...logs, sinceSeconds }, uid),
      read({ method: "resources", resource: "events", namespace, fieldSelector }),
    ]);
    return {
      partial: !!(
        pod.truncated ||
        fields(events.result).truncated ||
        fields(events.result).error ||
        fields(previous?.result).error ||
        fields(current.result).error
      ),
      pod: { name, namespace, ref: pod.ref, phase: pod.phase, containers: pod.containers, conditions: pod.conditions },
      container,
      sinceSeconds,
      previous: previous?.result,
      current: current.result,
      events: events.result,
    };
  }
  if (request.method !== "compare") throw new AiReadError("INVALID_QUERY");
  const deployment = await read({ method: "resources", resource: "deployments", namespace, name });
  if (fields(deployment.result).error) return deployment.result;
  const metadata = fields(fields(deployment.data).metadata);
  if (
    (fields(deployment.data).kind && fields(deployment.data).kind !== "Deployment") ||
    typeof metadata.uid !== "string" ||
    !metadata.uid ||
    metadata.namespace !== namespace ||
    metadata.name !== name
  )
    return { error: "Cannot verify Deployment identity" };
  const spec = fields(fields(deployment.data).spec);
  const container = request.container ?? entries(fields(fields(spec.template).spec).containers)[0]?.name;
  if (typeof container !== "string") return { error: "Missing Deployment container name" };
  aiLogQuery({ method: "logs", name, namespace, container });
  const scope = { namespace, labelSelector: deploymentSelector(fields(spec.selector)) };
  const [sets, pods] = await Promise.all([
    read({ method: "resources", resource: "replicasets", ...scope }),
    read({ method: "pods", ...scope }),
  ]);
  if (fields(sets.result).error) return sets.result;
  if (fields(pods.result).error) return pods.result;
  const owned = new Map<string, string>();
  for (const item of entries(fields(sets.data).items)) {
    if (item.kind && item.kind !== "ReplicaSet") continue;
    const owner = controller(item, "Deployment");
    const set = fields(item.metadata);
    if (
      owner?.uid === metadata.uid &&
      owner?.name === name &&
      set.namespace === namespace &&
      typeof set.uid === "string" &&
      set.uid &&
      typeof set.name === "string"
    )
      owned.set(set.uid, set.name);
  }
  const candidates = new Map<string, { uid: string; running: boolean }>();
  let matchedPods = 0;
  for (const item of entries(fields(pods.data).items)) {
    if (item.kind && item.kind !== "Pod") continue;
    const phase = fields(item.status).phase;
    if (phase === "Failed" || phase === "Succeeded") continue;
    const owner = controller(item, "ReplicaSet");
    const pod = fields(item.metadata);
    if (
      owner &&
      typeof owner.uid === "string" &&
      owned.has(owner.uid) &&
      owned.get(owner.uid) === owner.name &&
      pod.namespace === namespace &&
      typeof pod.name === "string" &&
      /^[a-z0-9][a-z0-9.-]{0,252}$/.test(pod.name) &&
      typeof pod.uid === "string" &&
      pod.uid &&
      !pod.deletionTimestamp
    ) {
      matchedPods++;
      const spec = fields(item.spec);
      if (phase === "Pending" && !spec.nodeName) continue;
      const containers = [
        ...entries(spec.containers),
        ...entries(spec.initContainers),
        ...entries(spec.ephemeralContainers),
      ];
      if (containers.length && !containers.some((entry) => entry.name === container)) continue;
      candidates.set(pod.name, { uid: pod.uid, running: phase === "Running" });
    }
  }
  const selected = [...candidates].sort(([, a], [, b]) => Number(b.running) - Number(a.running)).slice(0, 3);
  const replicas = await Promise.all(
    selected.map(async ([name, { uid }]) => ({
      name,
      logs: (await read({ method: "logs", namespace, name, container, sinceSeconds }, uid)).result,
    })),
  );
  const truncated = matchedPods > replicas.length || !!fields(sets.result).truncated || !!fields(pods.result).truncated;
  const partial = truncated || replicas.length < 2 || replicas.some(({ logs }) => fields(logs).error);
  return {
    deployment: name,
    namespace,
    container,
    sinceSeconds,
    replicas,
    matchedPods,
    truncated,
    partial,
  };
}
