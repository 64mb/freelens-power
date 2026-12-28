#!/usr/bin/env node
const { readFileSync, existsSync, writeFileSync } = require("node:fs");
const { basename } = require("node:path");

// exercise the real CLI transport and Kubernetes reads without sending data to a provider
const provider = basename(process.argv[1]);
const prompt = readFileSync(0, "utf8");
const reads = prompt
  .split("\nTool result: ")
  .slice(1)
  .map((part) => JSON.parse(part.split("\n")[0]));
const [, namespace, labelSelector] = prompt.match(/namespace (power-ai-[\da-f-]+) matching (app=[a-z-]+)/) ?? [];

function waitForTest(stage) {
  const file = `${__dirname}/${stage}`;
  writeFileSync(file, "");
  const deadline = Date.now() + 60000;
  while (!existsSync(`${file}.resume`)) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for test");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

function diagnosticTurn([, method, name, namespace]) {
  if (!reads.length) return { tool: { method, name, namespace }, text: "" };
  const [result] = reads;
  if (reads.length !== 1 || result.partial !== false || result.container !== "worker")
    throw new Error("Incomplete diagnostic evidence");
  const marker = (logs) => logs?.lines?.[0]?.match(/marker=(\S+)/)?.[1];
  if (method === "diagnose") {
    if (
      result.pod?.name !== name ||
      result.pod.namespace !== namespace ||
      !result.events?.items?.some((event) => event.reason && event.target?.name === name)
    )
      throw new Error("Expected events for the diagnosed pod");
    return { tool: null, text: [name, marker(result.previous), marker(result.current)].join(" ") };
  }
  if (
    result.deployment !== name ||
    result.namespace !== namespace ||
    result.matchedPods !== 2 ||
    result.truncated !== false ||
    result.replicas?.length !== 2
  )
    throw new Error("Expected two owned replicas");
  return { tool: null, text: result.replicas.map((replica) => `${replica.name} ${marker(replica.logs)}`).join("\n") };
}

function nextTurn() {
  const request = [...prompt.matchAll(/Probe (diagnose|compare) ([a-z0-9-]+) in (power-ai-[\da-f-]+)/g)].at(-1);
  if (request) return diagnosticTurn(request);
  if (!namespace || !labelSelector) throw new Error("Missing probe request");
  if (!reads.length) return { tool: { method: "pods", namespace, labelSelector }, text: "" };
  const pod = reads[0].items?.[0];
  const worker = pod?.containers?.find((container) => container.name === "worker");
  if (
    reads[0].items?.length !== 1 ||
    pod?.namespace !== namespace ||
    !pod?.ref ||
    worker?.lastTermination?.exitCode !== 42
  )
    throw new Error("Missing restart evidence");
  const logs = { method: "logs", ref: pod.ref };
  const scenario = prompt.match(/Exercise (restricted|switch|interrupt) access/)?.[1];
  if (scenario) {
    const tool = { ...logs, container: "worker" };
    if (reads.length === 1) {
      if (scenario === "restricted")
        return {
          tool: [tool, { method: "pods", namespace: "default", labelSelector }, { method: "pods", labelSelector }],
          text: "",
        };
      waitForTest("ready");
      return { tool, text: "" };
    }
    if (scenario === "restricted") {
      if (reads.length !== 4 || reads.slice(1).some((read) => !read.error?.startsWith("FORBIDDEN:")))
        throw new Error("Expected forbidden logs and out-of-scope pod lists");
      return { tool: null, text: `${pod.name} scoped reads only` };
    }
    if (scenario === "interrupt" && reads.length === 2) {
      if (!/^(SERVER_ERROR|READ_UNAVAILABLE|TIMEOUT):/.test(reads[1].error))
        throw new Error("Expected a transport failure");
      waitForTest("retry");
      return { tool: { ...tool, previous: true }, text: "" };
    }
    const marker = reads.at(-1).lines?.[0]?.match(/marker=(\S+)/)?.[1];
    if (!marker) throw new Error("Missing authorized log marker");
    return { tool: null, text: `${pod.name} ${marker}` };
  }
  // deliberately omit the container once to exercise recovery from a rejected log request
  if (reads.length === 1) return { tool: logs, text: "" };
  if (!reads[1].error?.startsWith("LOG_BAD_REQUEST:")) throw new Error("Expected an ambiguous log request");
  if (reads.length === 2)
    return {
      tool: [
        { ...logs, container: "worker", previous: true },
        { ...logs, container: "worker", sinceSeconds: 900 },
        { ...logs, container: "sidecar" },
        { method: "resources", resource: "events", namespace, fieldSelector: `involvedObject.name=${pod.name}` },
      ],
      text: "",
    };
  if (!reads[5]?.items?.some((event) => event.reason && event.target?.name === pod.name))
    throw new Error("Missing pod events");
  const markers = reads.slice(2, 5).map((result) => result.lines?.[0]?.match(/marker=(\S+)/)?.[1]);
  return { tool: null, text: [pod.name, ...markers].join("\n") };
}

const turn = nextTurn();
const emit = (event) => console.log(JSON.stringify(event));
if (provider === "codex") {
  emit({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(turn) } });
  emit({ type: "turn.completed" });
} else if (provider === "claude") {
  emit({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(turn) });
} else if (provider === "pi") {
  const call = { type: "toolCall", name: "freelens_response", id: "probe", arguments: turn };
  const tool = { toolName: call.name, toolCallId: call.id };
  emit({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [call] } });
  emit({ type: "tool_execution_start", ...tool, args: turn });
  emit({ type: "tool_execution_end", ...tool, isError: false, result: { details: { freelensResponse: turn } } });
  emit({ type: "agent_settled", aborted: false });
} else throw new Error("Unknown CLI");
