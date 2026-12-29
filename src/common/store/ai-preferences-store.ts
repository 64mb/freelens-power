import { Common } from "@freelensapp/extensions";
import { action, makeObservable, observable } from "mobx";
import { type AiAttachmentReceipt, normalizeAiAttachmentReceipts } from "../ai-attachments";
import { type AiResourceReference, normalizeAiReferences } from "../ai-extras";
import {
  CLAUDE_REASONING_EFFORTS,
  CODEX_API_MODELS,
  CODEX_API_REASONING_EFFORTS,
  CODEX_REASONING_EFFORTS,
  PI_REASONING_EFFORTS,
} from "../ai-models";
import { DEFAULT_AI_CLUSTER_PROMPT, DEFAULT_AI_SYSTEM_PROMPT, upgradeBundledAiPrompt } from "../ai-prompts";
import { normalizeUnsupportedResources } from "../ai-unsupported-resources";

import type { AiApiServiceTier, AiChatMessage, AiProvider } from "../ai";

export interface AiMessage extends AiChatMessage {
  attachments?: AiAttachmentReceipt[];
  references?: AiResourceReference[];
  provider?: AiProvider;
}
export interface AiPreferencesModel {
  enabled: boolean;
  provider: AiProvider;
  codexApiModel: string;
  codexApiReasoningEffort: string;
  codexApiServiceTier: AiApiServiceTier;
  piSpeed: AiApiServiceTier;
  piModel: string;
  piReasoningEffort: string;
  claudeModel: string;
  claudeReasoningEffort: string;
  claudeSpeed: "default" | "fast";
  systemPrompt: string;
  clusterPrompt: string;
  model: string;
  reasoningEffort: string;
  speed: AiApiServiceTier;
  chatFontSize: number;
  chatPanelWidth: number;
  conversations: Record<string, AiMessage[]>;
}

export class AiPreferencesStore extends Common.Store.ExtensionStore<AiPreferencesModel> {
  enabled = false;
  provider: AiProvider = "codex";
  codexApiModel = CODEX_API_MODELS[0].id;
  codexApiReasoningEffort = "low";
  codexApiServiceTier: AiApiServiceTier = "default";
  piSpeed: AiApiServiceTier = "default";
  piModel = "";
  piReasoningEffort = "";
  claudeModel = "";
  claudeReasoningEffort = "";
  claudeSpeed: "default" | "fast" = "default";
  systemPrompt = DEFAULT_AI_SYSTEM_PROMPT;
  clusterPrompt = DEFAULT_AI_CLUSTER_PROMPT;
  model = "";
  reasoningEffort = "";
  speed: AiApiServiceTier = "default";
  chatFontSize = 14;
  chatPanelWidth = 560;
  conversations: Record<string, AiMessage[]> = {};

  constructor() {
    super({
      configName: "ai-preferences",
      defaults: {
        enabled: false,
        provider: "codex",
        codexApiModel: CODEX_API_MODELS[0].id,
        codexApiReasoningEffort: "low",
        codexApiServiceTier: "default",
        piSpeed: "default",
        piModel: "",
        piReasoningEffort: "",
        claudeModel: "",
        claudeReasoningEffort: "",
        claudeSpeed: "default",
        systemPrompt: DEFAULT_AI_SYSTEM_PROMPT,
        clusterPrompt: DEFAULT_AI_CLUSTER_PROMPT,
        model: "",
        reasoningEffort: "",
        speed: "default",
        chatFontSize: 14,
        chatPanelWidth: 560,
        conversations: {},
      },
    });
    makeObservable(this, {
      enabled: observable,
      provider: observable,
      codexApiModel: observable,
      codexApiReasoningEffort: observable,
      codexApiServiceTier: observable,
      piSpeed: observable,
      piModel: observable,
      piReasoningEffort: observable,
      claudeModel: observable,
      claudeReasoningEffort: observable,
      claudeSpeed: observable,
      systemPrompt: observable,
      clusterPrompt: observable,
      model: observable,
      reasoningEffort: observable,
      speed: observable,
      chatFontSize: observable,
      chatPanelWidth: observable,
      setChatPanelWidth: action,
      conversations: observable,
      fromStore: action,
      setMessages: action,
    });
  }

  fromStore(data: Partial<AiPreferencesModel>): void {
    this.enabled = data?.enabled === true;
    this.provider =
      data?.provider === "codex-api"
        ? "codex-api"
        : data?.provider === "pi"
          ? "pi"
          : data?.provider === "claude"
            ? "claude"
            : "codex";
    this.codexApiModel =
      typeof data?.codexApiModel === "string" && data.codexApiModel.trim()
        ? data.codexApiModel
        : CODEX_API_MODELS[0].id;
    this.codexApiServiceTier =
      data?.codexApiServiceTier === "fast" || data?.codexApiServiceTier === "ultrafast"
        ? data.codexApiServiceTier
        : "default";
    const codexApiReasoningEffort = data?.codexApiReasoningEffort ?? "low";
    this.codexApiReasoningEffort = CODEX_API_REASONING_EFFORTS.includes(codexApiReasoningEffort)
      ? codexApiReasoningEffort
      : "low";
    this.piSpeed = data?.piSpeed === "fast" || data?.piSpeed === "ultrafast" ? data.piSpeed : "default";
    this.piModel = typeof data?.piModel === "string" ? data.piModel : "";
    const piReasoningEffort = data?.piReasoningEffort ?? "";
    this.piReasoningEffort = PI_REASONING_EFFORTS.includes(piReasoningEffort) ? piReasoningEffort : "";
    this.claudeModel = typeof data?.claudeModel === "string" ? data.claudeModel : "";
    const claudeReasoningEffort = data?.claudeReasoningEffort ?? "";
    this.claudeReasoningEffort = CLAUDE_REASONING_EFFORTS.includes(claudeReasoningEffort) ? claudeReasoningEffort : "";
    this.claudeSpeed = data?.claudeSpeed === "fast" ? "fast" : "default";
    if (typeof data?.systemPrompt === "string")
      this.systemPrompt = upgradeBundledAiPrompt(data.systemPrompt, "systemPrompt");
    if (typeof data?.clusterPrompt === "string")
      this.clusterPrompt = upgradeBundledAiPrompt(data.clusterPrompt, "clusterPrompt");
    this.model = typeof data?.model === "string" ? data.model : "";
    const reasoningEffort = data?.reasoningEffort ?? "";
    this.reasoningEffort = CODEX_REASONING_EFFORTS.includes(reasoningEffort) ? reasoningEffort : "";
    this.speed = data?.speed === "fast" || data?.speed === "ultrafast" ? data.speed : "default";
    this.chatFontSize =
      typeof data?.chatFontSize === "number" &&
      Number.isInteger(data.chatFontSize) &&
      data.chatFontSize >= 10 &&
      data.chatFontSize <= 24
        ? data.chatFontSize
        : 14;
    this.chatPanelWidth =
      typeof data?.chatPanelWidth === "number" && Number.isFinite(data.chatPanelWidth)
        ? Math.min(10000, Math.max(360, Math.round(data.chatPanelWidth)))
        : 560;
    this.conversations = {};
    if (data?.conversations && typeof data.conversations === "object") {
      for (const [key, messages] of Object.entries(data.conversations)) {
        if (Array.isArray(messages))
          this.setMessages(
            key,
            messages.filter(
              (message) =>
                message &&
                (message.role === "user" || message.role === "assistant") &&
                typeof message.text === "string",
            ),
          );
      }
    }
  }

  setChatPanelWidth(width: number): void {
    this.chatPanelWidth = Number.isFinite(width) ? Math.min(10000, Math.max(360, Math.round(width))) : 560;
  }

  setMessages(key: string, messages: AiMessage[]): void {
    this.conversations = {
      ...this.conversations,
      [key]: messages.map(({ role, text, provider, references, attachments, unsupportedResources }) => {
        const failures =
          role === "assistant" && key !== "global" ? normalizeUnsupportedResources(unsupportedResources) : [];
        return {
          role,
          text,
          ...(role === "user" && normalizeAiAttachmentReceipts(attachments).length
            ? { attachments: normalizeAiAttachmentReceipts(attachments) }
            : {}),
          ...(provider === "claude" || provider === "pi" || provider === "codex-api" ? { provider } : {}),
          ...(role === "assistant" && normalizeAiReferences(references).length
            ? { references: normalizeAiReferences(references) }
            : {}),
          ...(failures.length ? { unsupportedResources: failures } : {}),
        };
      }),
    };
  }

  toJSON(): AiPreferencesModel {
    return {
      enabled: this.enabled,
      provider: this.provider,
      codexApiModel: this.codexApiModel,
      codexApiReasoningEffort: this.codexApiReasoningEffort,
      codexApiServiceTier: this.codexApiServiceTier,
      piSpeed: this.piSpeed,
      piModel: this.piModel,
      piReasoningEffort: this.piReasoningEffort,
      claudeModel: this.claudeModel,
      claudeReasoningEffort: this.claudeReasoningEffort,
      claudeSpeed: this.claudeSpeed,
      systemPrompt: this.systemPrompt,
      clusterPrompt: this.clusterPrompt,
      model: this.model,
      reasoningEffort: this.reasoningEffort,
      speed: this.speed,
      chatFontSize: this.chatFontSize,
      chatPanelWidth: this.chatPanelWidth,
      conversations: JSON.parse(JSON.stringify(this.conversations)),
    };
  }
}
