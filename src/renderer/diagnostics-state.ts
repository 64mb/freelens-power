export interface DiagnosticsResourceScope {
  kind: string;
  name: string;
  uid?: string;
}

export interface DiagnosticsViewState {
  tab: "Consumers" | "Timeline" | "Pending" | "Not ready";
  filter: string;
  namespaceScope?: string;
  resourceScope?: DiagnosticsResourceScope;
  needsAttention: boolean;
  groupMode: string;
  namespacesOpen: string[];
  sort: string;
  expanded: string[];
  selected: string;
  pendingUid: string;
  notReadyUid?: string;
  reason: string;
  warningOnly: boolean;
  groupedTimeline: boolean;
  openTimeline: string[];
  scrollTop: number;
}
// renderer memory stores view preferences only, never snapshots or resource contents
const states = new Map<string, { view: DiagnosticsViewState; identity?: string }>();
export function readDiagnosticsState(clusterId: string, identity?: string): DiagnosticsViewState {
  const saved = states.get(clusterId);
  if (saved && (!identity || !saved.identity || saved.identity === identity)) return saved.view;
  return {
    tab: "Consumers",
    filter: "",
    needsAttention: true,
    groupMode: "workload",
    namespacesOpen: [],
    sort: "cpu",
    expanded: [],
    selected: "",
    pendingUid: "",
    reason: "",
    warningOnly: true,
    groupedTimeline: true,
    openTimeline: [],
    scrollTop: 0,
  };
}
export function saveDiagnosticsState(clusterId: string, state: DiagnosticsViewState, identity?: string): void {
  if (!clusterId) return;
  states.delete(clusterId);
  states.set(clusterId, { view: state, identity });
  if (states.size > 30) states.delete(states.keys().next().value!);
}
export function clearDiagnosticsStates(): void {
  states.clear();
}

export const DIAGNOSTICS_NAMESPACE_EVENT = "power-diagnostics-namespace";
export function focusDiagnosticsNamespace(
  clusterId: string,
  namespace?: string,
  resourceScope?: DiagnosticsResourceScope,
  identity?: string,
): void {
  if (!clusterId || (!namespace && !resourceScope)) return;
  saveDiagnosticsState(
    clusterId,
    {
      ...readDiagnosticsState(clusterId, identity),
      tab: "Consumers",
      namespaceScope: namespace,
      resourceScope,
      filter: "",
      needsAttention: false,
      groupMode: namespace ? "namespace" : "workload",
      namespacesOpen: namespace ? [namespace] : [],
      scrollTop: 0,
    },
    identity,
  );
  window.dispatchEvent(
    new CustomEvent(DIAGNOSTICS_NAMESPACE_EVENT, { detail: { clusterId, namespace, resourceScope } }),
  );
}

export const DIAGNOSTICS_ATTENTION_EVENT = "power-diagnostics-attention";
export function focusDiagnosticsAttention(clusterId: string, identity?: string): void {
  if (!clusterId) return;
  saveDiagnosticsState(
    clusterId,
    {
      ...readDiagnosticsState(clusterId, identity),
      tab: "Consumers",
      namespaceScope: undefined,
      resourceScope: undefined,
      filter: "",
      needsAttention: true,
      groupMode: "workload",
      namespacesOpen: [],
      scrollTop: 0,
    },
    identity,
  );
  window.dispatchEvent(new CustomEvent(DIAGNOSTICS_ATTENTION_EVENT, { detail: { clusterId } }));
}

export const DIAGNOSTICS_TIMELINE_EVENT = "power-diagnostics-timeline";
export function focusDiagnosticsTimeline(clusterId: string, identity?: string): void {
  if (!clusterId) return;
  saveDiagnosticsState(
    clusterId,
    {
      ...readDiagnosticsState(clusterId, identity),
      tab: "Timeline",
      namespaceScope: undefined,
      resourceScope: undefined,
      filter: "",
      selected: "",
      reason: "",
      warningOnly: true,
      openTimeline: [],
      scrollTop: 0,
    },
    identity,
  );
  window.dispatchEvent(new CustomEvent(DIAGNOSTICS_TIMELINE_EVENT, { detail: { clusterId } }));
}
