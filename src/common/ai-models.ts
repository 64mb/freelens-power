export const AI_MODELS_CHANNEL = "freelens-power:ai-models";
export const CODEX_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
export const CLAUDE_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export const PI_REASONING_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface AiModel {
  id: string;
  label: string;
  defaultReasoningEffort: string;
  reasoningEfforts: string[];
  speedTiers?: string[];
}

export function piModelLabel(id: string): string | undefined {
  const model = id.split("/").at(-1);
  if (model === "gpt-6.3-astra") return "GPT-6.3 Astra";
  if (model === "gpt-6.2-sol") return "GPT-6.2 Sol";
  if (model === "glm-5-3") return "GLM 5.3";
  if (model === "deepseek-v4-flash") return "DeepSeek V4 Flash";
  return undefined;
}

export function piModelEfforts(id: string): string[] {
  if (piModelLabel(id)?.startsWith("GPT-")) return ["minimal", "low", "medium", "high", "xhigh"];
  if (piModelLabel(id) === "DeepSeek V4 Flash") return ["off", "minimal", "low", "medium", "high", "xhigh"];
  if (piModelLabel(id) === "GLM 5.3") return ["low", "high", "max"];
  return [];
}

export const CODEX_API_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const CODEX_62_MODELS: AiModel[] = ["Sol", "Astra"].map((name) => ({
  id: `gpt-6.2-${name.toLowerCase()}`,
  label: `GPT-6.2 ${name}`,
  reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
  defaultReasoningEffort: "low",
}));

export const CODEX_FALLBACK_MODELS: AiModel[] = [
  ...CODEX_62_MODELS,
  {
    id: "gpt-6.3-astra",
    label: "GPT-6.3 Astra",
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultReasoningEffort: "medium",
  },
];

export const CODEX_API_MODELS: AiModel[] = [
  {
    id: "gpt-6.1-sol",
    label: "GPT-6.1 Sol",
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultReasoningEffort: "medium",
  },
  ...CODEX_FALLBACK_MODELS,
];

export function piSupportsServiceTier(model: string): boolean {
  return /^(openai|openai-codex)\/gpt-(6\.2-sol|6\.3-astra)$/.test(model);
}
