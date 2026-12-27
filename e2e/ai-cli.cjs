#!/usr/bin/env node
const { readFileSync } = require("node:fs");
const { basename } = require("node:path");

// exercise the real CLI transport and Kubernetes reads without sending data to a provider
const provider = basename(process.argv[1]);
const prompt = readFileSync(0, "utf8");
const reads = prompt
  .split("\nTool result: ")
  .slice(1)
  .map((part) => JSON.parse(part.split("\n")[0]));
const [, namespace, labelSelector] = prompt.match(/namespace (power-ai-[\da-f-]+) matching (app=[a-z-]+)/) ?? [];

function nextTurn() {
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
  // deliberately omit the container once to exercise recovery from a rejected log request
  if (reads.length === 1) return { tool: logs, text: "" };
  if (!reads[1].error?.startsWith("LOG_BAD_REQUEST:")) throw new Error("Expected an ambiguous log request");
  if (reads.length === 2)
    return {
      tool: [
        { ...logs, container: "worker", previous: true },
        { ...logs, container: "worker" },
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
