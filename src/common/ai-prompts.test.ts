import { expect, it } from "vitest";
import {
  aiWorkspacePrompt,
  DEFAULT_AI_CLUSTER_PROMPT,
  DEFAULT_AI_SYSTEM_PROMPT,
  LEGACY_AI_CLUSTER_PROMPT,
  LEGACY_AI_SYSTEM_PROMPT,
  PREVIOUS_AI_CLUSTER_PROMPT,
  PREVIOUS_AI_SYSTEM_PROMPT,
  PREVIOUS_CONCISE_AI_CLUSTER_PROMPT,
  PREVIOUS_CONCISE_AI_SYSTEM_PROMPT,
  PREVIOUS_SEVERITY_AI_SYSTEM_PROMPT,
  upgradeBundledAiPrompt,
} from "./ai-prompts";

it("upgrades only exact bundled defaults and preserves manual prompt edits", () => {
  expect(upgradeBundledAiPrompt(LEGACY_AI_SYSTEM_PROMPT, "systemPrompt")).toBe(DEFAULT_AI_SYSTEM_PROMPT);
  expect(upgradeBundledAiPrompt(LEGACY_AI_CLUSTER_PROMPT, "clusterPrompt")).toBe(DEFAULT_AI_CLUSTER_PROMPT);
  const customized = `${LEGACY_AI_SYSTEM_PROMPT}\nMy manual instruction`;
  expect(upgradeBundledAiPrompt(customized, "systemPrompt")).toBe(customized);
  expect(upgradeBundledAiPrompt("", "systemPrompt")).toBe("");
});

it("preserves defaults manually copied into a different prompt field", () => {
  expect(upgradeBundledAiPrompt(LEGACY_AI_SYSTEM_PROMPT, "clusterPrompt")).toBe(LEGACY_AI_SYSTEM_PROMPT);
  expect(upgradeBundledAiPrompt(LEGACY_AI_CLUSTER_PROMPT, "systemPrompt")).toBe(LEGACY_AI_CLUSTER_PROMPT);
});

it("upgrades the previous bundled defaults without replacing custom instructions or other fields", () => {
  expect(upgradeBundledAiPrompt(PREVIOUS_AI_SYSTEM_PROMPT, "systemPrompt")).toBe(DEFAULT_AI_SYSTEM_PROMPT);
  expect(upgradeBundledAiPrompt(PREVIOUS_AI_CLUSTER_PROMPT, "clusterPrompt")).toBe(DEFAULT_AI_CLUSTER_PROMPT);
  for (const [field, previous, current] of [
    ["systemPrompt", PREVIOUS_AI_SYSTEM_PROMPT, DEFAULT_AI_SYSTEM_PROMPT],
    ["clusterPrompt", PREVIOUS_AI_CLUSTER_PROMPT, DEFAULT_AI_CLUSTER_PROMPT],
  ] as const) {
    const customized = `${previous}\nUse my preferred format`;
    expect(upgradeBundledAiPrompt(customized, field)).toBe(customized);
    expect(upgradeBundledAiPrompt(current, field)).toBe(current);
  }
  expect(upgradeBundledAiPrompt(PREVIOUS_AI_SYSTEM_PROMPT, "clusterPrompt")).toBe(PREVIOUS_AI_SYSTEM_PROMPT);
  expect(upgradeBundledAiPrompt(PREVIOUS_AI_CLUSTER_PROMPT, "systemPrompt")).toBe(PREVIOUS_AI_CLUSTER_PROMPT);
});

it("upgrades the concise bundled prompts to evidence-based severity markers without changing custom prefixes", () => {
  for (const [field, previous, current] of [
    ["systemPrompt", PREVIOUS_CONCISE_AI_SYSTEM_PROMPT, DEFAULT_AI_SYSTEM_PROMPT],
    ["clusterPrompt", PREVIOUS_CONCISE_AI_CLUSTER_PROMPT, DEFAULT_AI_CLUSTER_PROMPT],
  ] as const) {
    expect(upgradeBundledAiPrompt(previous, field)).toBe(current);
    const customized = `Use my preferred terminology.\n${previous}`;
    expect(upgradeBundledAiPrompt(customized, field)).toBe(customized);
    expect(current).toContain("🔴 CRIT, 🟠 HIGH, 🟡 MEDIUM, 🔵 LOW");
    expect(current).toContain("Do not attach severity markers to hypotheses or missing evidence");
    expect(current).toContain("Use ✅ only when no problems are confirmed in the inspected sample");
    expect(current).toContain("critical means confirmed service outage or actual data loss/corruption");
    expect(current).toContain("high means substantial partial unavailability or major degradation");
    expect(current).toContain("medium means localized recoverable degradation");
    expect(current).toContain("low means a minor confirmed issue without observed availability impact");
    expect(current).toContain(
      "Warning events, missing metrics or replica counts alone do not establish service impact or severity",
    );
    expect(current).toContain("120-180 words");
    expect(current).toContain("user's language");
  }
  expect(upgradeBundledAiPrompt(PREVIOUS_CONCISE_AI_SYSTEM_PROMPT, "clusterPrompt")).toBe(
    PREVIOUS_CONCISE_AI_SYSTEM_PROMPT,
  );
  expect(upgradeBundledAiPrompt(PREVIOUS_CONCISE_AI_CLUSTER_PROMPT, "systemPrompt")).toBe(
    PREVIOUS_CONCISE_AI_CLUSTER_PROMPT,
  );
});

it("replaces inventory-first guidance only in the exact bundled system prompt", () => {
  const previous = PREVIOUS_SEVERITY_AI_SYSTEM_PROMPT;
  expect(previous).toContain("Start with inventory");
  expect(upgradeBundledAiPrompt(previous, "systemPrompt")).toBe(DEFAULT_AI_SYSTEM_PROMPT);
  expect(upgradeBundledAiPrompt(previous, "clusterPrompt")).toBe(previous);
  const customized = `${previous}\nKeep my format`;
  expect(upgradeBundledAiPrompt(customized, "systemPrompt")).toBe(customized);
  expect(DEFAULT_AI_SYSTEM_PROMPT).not.toContain("Start with inventory");
  for (const method of ["diagnose", "compare", "sinceSeconds"]) expect(DEFAULT_AI_SYSTEM_PROMPT).toContain(method);
});

it("keeps live diagnostics distinct from saved capture SQL and dashboard reads", () => {
  const logs = aiWorkspacePrompt("power-logs", true);
  expect(logs).toContain("Never use live reads to infer captured rows");
  expect(logs).toContain("SELECT MAX(timestamp) FROM logs");
  expect(logs).toContain("Draft queries only");
  expect(aiWorkspacePrompt("power-logs", false)).toBe("");
  expect(aiWorkspacePrompt("dashboard", false)).toContain("dashboard read tool");
  expect(aiWorkspacePrompt("dashboard", true)).toBe("");
});
