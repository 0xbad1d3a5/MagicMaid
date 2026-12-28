import { z } from "zod";
import type { CopilotBridgeStatus } from "../../bridge/copilot-bridge.js";
import type { GatewayStatus } from "../../discord/gateway.js";
import type { DiscordEmbed } from "../../discord/rest-client.js";
import type { VoiceManagerStatus } from "../../voice/voice-manager.js";
import type { Reading } from "../refresh-window.js";
import { COLORS } from "./card.js";

export const daemonHealth = z.object({
  status: z.literal("ok"),
  uptime_seconds: z.number(),
  connected_workers: z.number(),
  worker_count: z.number(),
  running_turns: z.number(),
});
export const asrHealth = z.object({
  status: z.literal("ok"),
  model: z.string().optional(),
  vram_allocated_mb: z.number().optional(),
});
export const ttsHealth = z.object({ service: z.string().min(1), version: z.string().optional() });
export const gpuHealth = z.object({
  upstream_running: z.array(z.object({ model: z.string().optional() })).nullable(),
  scheduler: z.object({ queued: z.array(z.unknown()).nullable() }),
});

export interface ServicesCardInput {
  gateway: GatewayStatus;
  bridge: Pick<CopilotBridgeStatus, "busy" | "users">;
  voice: VoiceManagerStatus;
  httpUptimeSeconds: number;
  mcpSessions: number;
  /** Services that aren't set up are `disabled` and left out. */
  daemon: Reading<z.infer<typeof daemonHealth>>;
  asr: Reading<z.infer<typeof asrHealth>>;
  tts: Reading<z.infer<typeof ttsHealth>>;
  gpu: Reading<z.infer<typeof gpuHealth>>;
  daemonUrl: string | null;
  gpuLabel: string;
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

function overallState({ gateway, bridge, daemon, asr, tts, gpu }: ServicesCardInput): { headline: string; color: number } {
  const activeTurns = daemon.data?.running_turns ?? (bridge.busy ? bridge.users.filter((u) => u.busy).length : 0);
  const active = activeTurns > 0 ? ` · ⚡ ${activeTurns} active turn${activeTurns === 1 ? "" : "s"}` : "";
  if (!gateway.connected || daemon.state === "offline") return { headline: "🔴 Degraded", color: COLORS.degraded };
  if ([asr, tts, gpu].some((probe) => probe.state === "offline")) {
    return { headline: `🟡 Partial Degradation${active}`, color: COLORS.warn };
  }
  if ([daemon, asr, tts, gpu].some((probe) => probe.state === "unknown")) {
    return { headline: `⚪ Some checks unknown${active}`, color: COLORS.unknown };
  }
  return { headline: active ? `🟢 Operational${active}` : "🟢 All Systems Operational", color: COLORS.ok };
}

function daemonLine({ daemon, daemonUrl }: ServicesCardInput): string | null {
  if (daemon.state === "disabled") return null;
  if (daemon.state === "unknown") return "⚪ **ACP Daemon:** unknown";
  if (!daemon.data) return `🔴 **ACP Daemon:** unreachable (\`${daemonUrl}\`)`;
  const d = daemon.data;
  return `🟢 **ACP Daemon:** up \`${formatDuration(d.uptime_seconds)}\` · workers \`${d.connected_workers}/${d.worker_count}\` · active turns \`${d.running_turns}\``;
}

function voiceChannelLine({ voice }: ServicesCardInput): string {
  const [session] = voice.sessions;
  return session
    ? `🔊 **Voice Channel:** <#${session.voice_channel_id}> (\`${session.speaking ? "speaking" : session.state}\`, \`${session.utterances_transcribed}\` heard)`
    : "⚪ **Voice Channel:** idle (`auto-join ready`)";
}

function asrLine({ asr, voice }: ServicesCardInput): string | null {
  if (asr.state === "disabled") return null;
  if (asr.state === "unknown") return "⚪ **Local ASR:** unknown";
  if (!asr.data) return `🔴 **Local ASR:** offline (\`${voice.asr_model}\`)`;
  const { model, vram_allocated_mb: vramMb } = asr.data;
  return `🟢 **Local ASR:** \`${model ?? voice.asr_model}\`${vramMb ? ` · \`${(vramMb / 1024).toFixed(1)} GB\` VRAM` : ""}`;
}

function ttsLine({ tts }: ServicesCardInput): string | null {
  if (tts.state === "disabled") return null;
  if (tts.state === "unknown") return "⚪ **Local TTS:** unknown";
  if (!tts.data) return "🔴 **Local TTS:** ElvenReader offline";
  return `🟢 **Local TTS:** ElvenReader VoxCPM2${tts.data.version ? ` \`v${tts.data.version}\`` : ""} · \`48 kHz streaming\``;
}

function gpuLine({ gpu, gpuLabel }: ServicesCardInput): string | null {
  if (gpu.state === "disabled") return null;
  if (gpu.state === "unknown") return `⚪ **${gpuLabel}:** unknown`;
  if (!gpu.data) return `🔴 **${gpuLabel}:** unreachable`;
  const running = gpu.data.upstream_running?.map((m) => m.model).filter(Boolean).join(", ");
  const queued = gpu.data.scheduler.queued?.length ?? 0;
  return running ? `🔵 **${gpuLabel}:** \`${running}\` · queued \`${queued}\`` : `🟢 **${gpuLabel}:** idle · queued \`${queued}\``;
}

/** The headline is also returned on its own, because the card's text changes with every update. */
export function buildServicesCard(input: ServicesCardInput): { card: DiscordEmbed; headline: string } {
  const { gateway, httpUptimeSeconds, mcpSessions } = input;
  const { headline, color } = overallState(input);
  const gatewayLine = `${gateway.connected ? "🟢" : "🔴"} **HTTP / Gateway:** \`${gateway.state}\` · up \`${formatDuration(httpUptimeSeconds)}\` · MCP \`${mcpSessions}\` · reconnects \`${gateway.reconnect_count}\``;
  const field = (name: string, lines: Array<string | null>) => {
    const value = lines.filter(Boolean).join("\n").slice(0, 1024);
    return value ? [{ name, value, inline: false }] : [];
  };
  return {
    headline,
    card: {
      title: "✦ MagicMaid Status",
      description: `${headline} · Updated <t:${Math.floor(Date.now() / 1000)}:R>`,
      color,
      fields: [
        ...field("Core Services", [gatewayLine, daemonLine(input)]),
        ...field("Voice Services", [voiceChannelLine(input), asrLine(input), ttsLine(input)]),
        ...field("GPU Services", [gpuLine(input)]),
      ],
    },
  };
}
