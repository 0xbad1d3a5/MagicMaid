import type { CopilotBridgeStatus } from "../../bridge/copilot-bridge.js";
import type { PersistedThreadSession } from "../../bridge/store.js";
import type { DiscordEmbed } from "../../discord/rest-client.js";
import { formatModelBadge } from "../../models/model-badges.js";
import type { SandboxUsage } from "../../sandbox/docker-sandbox.js";
import { formatCompactNumber, renderUsageBar, type LocalCopilotUsage } from "../copilot-usage.js";
import type { Reading } from "../refresh-window.js";
import { describeContext, type SessionContext } from "../session-context.js";
import { COLORS, lengthOf, MAX_DESCRIPTION_LENGTH, toEmbed } from "./card.js";

/** A message can have 10 cards, and 4 are taken. */
const MAX_PEOPLE_CARDS = 6;
/** Discord silently stops drawing a card somewhere above 330, so people get their own. */
const MAX_PIECES = 300;

type User = CopilotBridgeStatus["users"][number];

export interface SandboxReading {
  userId: string;
  usage: Reading<{ running: SandboxUsage | null }>;
}

export interface UsersCardsInput {
  users: readonly User[];
  /** What Copilot offers. Empty if that isn't known. */
  availableModels: readonly string[];
  threads: readonly PersistedThreadSession[];
  runtimeOf(threadId: string): { connected: boolean; busy: boolean } | null;
  scheduleCount(threadId: string): number;
  sandboxes: readonly SandboxReading[];
  /** By session ID. */
  contexts: ReadonlyMap<string, SessionContext> | null;
  usageByUser: NonNullable<LocalCopilotUsage["byUserMonth"]>;
  emojis: ReadonlyMap<string, string>;
  /** How many characters all of these cards may have together. */
  room: number;
}

interface Person {
  heading: string;
  threads: string[];
  shown: number;
}

/** Emojis, mentions, times, code and bold text, and the plain text between them. */
function countPieces(text: string): number {
  const pieces = text.split(/(<[^>]+>|`[^`]+`|\*\*[^*]+\*\*|\p{Extended_Pictographic})/u).filter(Boolean);
  return pieces.length + pieces.filter((piece) => piece.startsWith("**")).length;
}

function describePeople(people: readonly Person[]): string {
  return people
    .map(({ heading, threads, shown }) => {
      const hidden = threads.length - shown;
      return [heading, ...threads.slice(0, shown), ...(hidden > 0 ? [`\u2003…and ${hidden} more.`] : [])].join("\n");
    })
    .join("\n\n");
}

/** Shows as many threads as Discord allows, one more for each person in turn, so nobody's list takes all the room. */
function fillCards(cards: readonly Person[][], room: number): string[] {
  const fits = () => {
    const texts = cards.map(describePeople);
    return texts.every((text) => text.length <= MAX_DESCRIPTION_LENGTH && countPieces(text) <= MAX_PIECES)
      && texts.reduce((sum, text) => sum + text.length, 0) <= room;
  };
  let growing = cards.flat();
  while (growing.length > 0) {
    growing = growing.filter((person) => {
      if (person.shown === person.threads.length) return false;
      person.shown += 1;
      if (fits()) return true;
      person.shown -= 1;
      return false;
    });
  }
  return cards.map(describePeople);
}

function formatBytes(bytes: number): string {
  const mb = bytes / 1024 ** 2;
  // Steps of 10 MB, so small changes don't edit the status message.
  return mb < 1_000 ? `${Math.round(mb / 10) * 10} MB` : `${(mb / 1024).toFixed(1)} GB`;
}

/** Our own ❒ emojis, because text can't have a colour. The second one is shown until they're uploaded. */
const SANDBOX_ICONS = {
  normal: ["sandbox_normal", "🟢"],
  raised: ["sandbox_raised", "🟡"],
  high: ["sandbox_high", "🔴"],
  unknown: ["sandbox_unknown", "⚪"],
} as const;

/** The quoted block under a user's name, and how full the sandbox is (0 to 1, whichever limit is closest). */
function describeSandbox(
  { data }: SandboxReading["usage"],
  emojis: ReadonlyMap<string, string>,
): { lines: string[]; fullness: number } {
  const heading = (level: keyof typeof SANDBOX_ICONS, state: string) => {
    const [emoji, fallback] = SANDBOX_ICONS[level];
    return `> ${emojis.get(emoji) ?? fallback} **Sandbox** · ${state}`;
  };
  if (!data) return { lines: [heading("unknown", "unknown")], fullness: 0 };
  const u = data.running;
  if (!u) return { lines: [heading("unknown", "not running (starts with the next command)")], fullness: 0 };
  const disk = u.diskBytes / u.diskLimitBytes;
  const fullness = Math.max(
    disk,
    u.memoryLimitBytes ? u.memoryBytes / u.memoryLimitBytes : 0,
    u.processLimit ? u.processes / u.processLimit : 0,
  );
  const memoryLimit = u.memoryLimitBytes ? ` / ${formatBytes(u.memoryLimitBytes)}` : "";
  const processLimit = u.processLimit ? ` / ${u.processLimit}` : "";
  return {
    lines: [
      heading(
        fullness >= 0.9 ? "high" : fullness >= 0.75 ? "raised" : "normal",
        `started <t:${Math.floor(Date.parse(u.startedAt) / 1000)}:R>`,
      ),
      `> **Disk:** \`${renderUsageBar(disk * 100, 10)}\` **${Math.round(disk * 100)}%** (\`${formatBytes(u.diskBytes)} / ${formatBytes(u.diskLimitBytes)}\`)`,
      `> **Memory:** \`${formatBytes(u.memoryBytes)}${memoryLimit}\` · **Processes:** \`${u.processes}${processLimit}\``,
    ],
    fullness,
  };
}

/** How long ago something happened, in 2 to 4 characters where possible: "now", "12m", "10h", "3d". */
export function formatAge(iso: string, nowMs = Date.now()): string {
  const minutes = Math.floor((nowMs - Date.parse(iso)) / 60_000);
  if (Number.isNaN(minutes)) return "?";
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  return minutes < 1_440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1_440)}d`;
}

/** The "Users & Threads" title, then a card for each person. */
export function buildUsersCards(input: UsersCardsInput): DiscordEmbed[] {
  const { users, threads, contexts, emojis, usageByUser, runtimeOf, scheduleCount } = input;

  const staysOpen = (t: PersistedThreadSession) => Boolean(t.pinned) || scheduleCount(t.thread_id) > 0;
  const openThreads = threads
    .filter((t) => !t.archived || staysOpen(t))
    .sort((a, b) => Number(staysOpen(b)) - Number(staysOpen(a)) || b.last_used_at.localeCompare(a.last_used_at));

  const listedModels = new Set(input.availableModels.map((m) => m.toLowerCase()));
  const missingMark = (model: string | null | undefined) =>
    model && listedModels.size > 0 && !listedModels.has(model.toLowerCase()) ? " ⚠️" : "";
  const contextOf = ({ session_id }: { session_id?: string | null }) => contexts?.get(session_id ?? "");

  const describeUser = (user: User): string => {
    const icon = user.model_outage ? "🔴" : user.busy ? "⚡" : user.acp_connected ? "🟢" : "⚪";
    const badge = formatModelBadge({
      model: user.model,
      reasoningEffort: user.reasoning_effort,
      contextTier: user.context_tier,
      emojiMap: emojis,
    });
    const missing = user.model_outage ? " ⚠️" : missingMark(user.model);
    const used = usageByUser[user.user_id];
    const credits = used && (used.aiCredits > 0 || used.apiCalls > 0) ? ` · \`${formatCompactNumber(used.aiCredits)} AIC\`` : "";
    const context = contextOf(user) ? ` · ${describeContext(contextOf(user))}` : "";
    return `${icon} <@${user.user_id}> (\`${user.role}\`) — ${badge}${missing}${credits}${context}`;
  };

  /** Shows the model only if it's set up differently from its owner's main chat. */
  const describeThread = (thread: PersistedThreadSession, owner: User): string => {
    const runtime = runtimeOf(thread.thread_id);
    const icon = runtime?.busy ? "⚡" : runtime?.connected ? "🟢" : "⚪";
    const main = { model: owner.model ?? null, effort: owner.reasoning_effort ?? null, tier: owner.context_tier ?? null };
    const model = thread.model !== undefined ? thread.model : main.model;
    const effort = thread.reasoning_effort !== undefined ? thread.reasoning_effort : main.effort;
    const tier = thread.context_tier !== undefined ? thread.context_tier : main.tier;
    const isCustom = model !== main.model || effort !== main.effort || tier !== main.tier;
    const badge = isCustom
      ? ` · ${formatModelBadge({ model, reasoningEffort: effort, contextTier: tier, emojiMap: emojis })}${missingMark(model)}`
      : "";
    const count = scheduleCount(thread.thread_id);
    const schedules = count > 0 ? ` · ${count} scheduled task${count === 1 ? "" : "s"}` : "";
    const context = contexts?.size ? `${describeContext(contextOf(thread))} ` : "";
    const activity = runtime?.busy ? "working" : formatAge(thread.last_used_at);
    return `\u2003${icon} ${context}<#${thread.thread_id}>${badge}${schedules} · \`${activity}\``;
  };

  const sandboxes = new Map(input.sandboxes.map(({ userId, usage }) => [userId, describeSandbox(usage, emojis)]));
  const people = users.map((user): Person => ({
    heading: [describeUser(user), ...(sandboxes.get(user.user_id)?.lines ?? [])].join("\n"),
    threads: openThreads.filter((t) => t.owner_user_id === user.user_id).map((thread) => describeThread(thread, user)),
    shown: 0,
  }));

  const fullestSandbox = Math.max(0, ...[...sandboxes.values()].map(({ fullness }) => fullness));
  const isWorking = users.some((u) => u.busy) || openThreads.some((t) => runtimeOf(t.thread_id)?.busy);
  const color = users.some((u) => u.model_outage) || fullestSandbox >= 0.9
    ? COLORS.degraded
    : fullestSandbox >= 0.75
      ? COLORS.warn
      : isWorking
        ? COLORS.active
        : COLORS.ok;

  const title = { title: "Users & Threads", color };
  const last = MAX_PEOPLE_CARDS - 1;
  const cards = [...people.slice(0, last).map((person) => [person]), people.slice(last)].filter((card) => card.length > 0);
  const texts = cards.length > 0 ? fillCards(cards, input.room - lengthOf([toEmbed(title)])) : ["No users configured."];
  return [title, ...texts.map((description) => ({ description, color }))];
}
