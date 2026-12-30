import type { DiscordEmbed } from "../../discord/rest-client.js";
import {
  computeMonthlyProjection,
  formatCompactNumber,
  type CopilotUsageSnapshot,
  type GitHubCopilotQuota,
} from "../copilot-usage.js";
import { renderUsageBar } from "./bars.js";
import { COLORS } from "./card.js";

export const CHART_FILENAME = "copilot-usage.png";

function healthOf(usage: CopilotUsageSnapshot, percentUsed: number): [dot: string, color: number] {
  if (!usage.local || !usage.quota) return ["⚪", COLORS.unknown];
  if (percentUsed >= 85) return ["🔴", COLORS.degraded];
  if (percentUsed >= 60) return ["🟡", COLORS.warn];
  return ["🟢", COLORS.ok];
}

function describeReset({ resetDate, resetDateUtc }: GitHubCopilotQuota): string {
  const unix = resetDateUtc ? Math.floor(Date.parse(resetDateUtc) / 1000) : NaN;
  if (Number.isFinite(unix)) return ` · resets <t:${unix}:R>`;
  return resetDate ? ` · resets \`${resetDate}\`` : "";
}

export function buildUsageCard(usage: CopilotUsageSnapshot, hasChart: boolean): DiscordEmbed {
  const { quota } = usage;
  const percentUsed = quota && !quota.unlimited ? Math.min(100, Math.max(0, 100 - quota.percentRemaining)) : 0;
  const [dot, color] = healthOf(usage, percentUsed);

  const lines: string[] = [];
  if (!quota) {
    lines.push("⚪ **Account Quota:** unknown");
  } else if (quota.unlimited) {
    lines.push(`${dot} **Account Quota:** \`unlimited\`${describeReset(quota)}`);
  } else {
    const unit = quota.tokenBasedBilling ? "AIC" : "reqs";
    const overage = quota.overageCount > 0 ? ` · overage \`+${formatCompactNumber(quota.overageCount)}\`` : "";
    lines.push(
      `${dot} **Account Quota:** \`${renderUsageBar(percentUsed, 10)}\` **${percentUsed.toFixed(1)}%** (\`${formatCompactNumber(quota.creditsUsed)} / ${formatCompactNumber(quota.entitlement)} ${unit}\` · \`${formatCompactNumber(quota.remaining)}\` left${overage})${describeReset(quota)}`,
    );
    const tetoUsed = computeMonthlyProjection(usage)?.tetoUsed ?? null;
    if (tetoUsed !== null && quota.creditsUsed > 0) {
      lines.push(
        `✦ **Teto:** **${((tetoUsed / quota.creditsUsed) * 100).toFixed(1)}%** of total usage (\`${formatCompactNumber(tetoUsed)} / ${formatCompactNumber(quota.creditsUsed)} ${unit}\`)`,
      );
    }
  }
  if (usage.local && quota && !hasChart) lines[0] += " · Chart unknown";

  return {
    title: "Usage & Quota",
    description: lines.join("\n"),
    color,
    ...(hasChart ? { image: { url: `attachment://${CHART_FILENAME}` } } : {}),
  };
}
