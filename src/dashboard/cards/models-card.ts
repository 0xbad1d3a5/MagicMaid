import { VALID_CONTEXT_TIERS, VALID_REASONING_EFFORTS } from "../../core/config.js";
import type { DiscordEmbed } from "../../discord/rest-client.js";
import type { CopilotModel } from "../../models/model-catalog.js";
import { formatAvailableModelsList, formatModelOptions, type ModelDisplay } from "../../models/model-controller.js";
import { COLORS } from "./card.js";

const TYPE_LABELS: Record<string, string> = {
  chat: "Chat",
  image: "Image",
  embeddings: "Embeddings",
  completion: "Completion",
  decisions: "Decisions",
};

export function buildModelsCard(models: readonly CopilotModel[] | null, display: ModelDisplay): DiscordEmbed {
  if (!models || models.length === 0) {
    return {
      title: "Available Models",
      description: "⚪ Unknown (Copilot's model list couldn't be read; retrying next refresh)",
      color: COLORS.unknown,
    };
  }
  const unique = [...new Map(models.map((m) => [m.id.toLowerCase(), m])).values()];
  const pickerModels = unique.filter((m) => m.picker && m.type === "chat");
  const [, ...pickerGroups] = formatAvailableModelsList(pickerModels.map((m) => m.id), null, display);
  const efforts = VALID_REASONING_EFFORTS.filter((effort) => pickerModels.some((m) => m.efforts?.includes(effort)));
  const apiOnly = new Map<string, string[]>();
  for (const m of unique) {
    if (m.picker && m.type === "chat") continue;
    const label = TYPE_LABELS[m.type] ?? m.type;
    apiOnly.set(label, [...(apiOnly.get(label) ?? []), `\`${m.id}\``]);
  }
  const lines: string[] = [];
  if (pickerGroups.length > 0) {
    lines.push(`**Model picker (${pickerModels.length})**`, ...pickerGroups);
    lines.push(...formatModelOptions(efforts, VALID_CONTEXT_TIERS, display.icons));
  }
  if (apiOnly.size > 0) {
    const count = unique.length - pickerModels.length;
    lines.push(`**API only (${count})**`, ...[...apiOnly].map(([label, ids]) => `- **${label}:** ${ids.join(" · ")}`));
  }
  return { title: `Available Models (${unique.length})`, description: lines.join("\n"), color: COLORS.ok };
}
