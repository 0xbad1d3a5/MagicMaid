import type { CopilotBridgeStatus } from "../../bridge/copilot-bridge.js";
import type { PersistedThreadSession } from "../../bridge/store.js";
import type { DiscordEmbed } from "../../discord/rest-client.js";
import { formatModelBadge } from "../../models/model-badges.js";
import type { SandboxUsage } from "../../sandbox/docker-sandbox.js";
import { formatCompactNumber, type LocalCopilotUsage } from "../copilot-usage.js";
import type { Reading } from "../refresh-window.js";
import type { SessionContext } from "../session-context.js";
import { describeContext, formatCreditsColumn, renderUsageBar } from "./bars.js";
import { COLORS, MAX_CARDS, MAX_CARDS_LENGTH, MAX_DESCRIPTION_LENGTH, toEmbeds } from "./card.js";

/** Discord silently stops drawing a card somewhere above 330, so everyone gets a card of their own. */
const MAX_PIECES = 300;
/** Wide letters and a hair space, because the C comes from another font than normal letters and sits badly next to them. */
const CREDITS = "ＡＩ\u200aℂ";

/** With a character that asks for plain text instead of a coloured emoji. */
const SCHEDULED = "⏰\ufe0e";
const BACKGROUND_JOB = "⚙\ufe0e";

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
  isScheduled(threadId: string): boolean;
  hasBackgroundJobs(threadId: string): boolean;
  sandboxes: readonly SandboxReading[];
  /** By session ID. */
  contexts: ReadonlyMap<string, SessionContext> | null;
  usageByUser: LocalCopilotUsage["byUserMonth"];
  /** By session ID. Null if unknown. */
  creditsBySession: LocalCopilotUsage["bySessionMonth"] | null;
  emojis: ReadonlyMap<string, string>;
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

function describePerson({ heading, threads, shown }: Person): string {
  const hidden = threads.length - shown;
  return [heading, ...threads.slice(0, shown), ...(hidden > 0 ? [`…and ${hidden} more.`] : [])].join("\n");
}

/** Shows as many threads as fit in everyone's card, one more for each person in turn, so nobody's list takes all the room. */
function fillCards(people: readonly Person[], maxCards: number, maxLength: number): string[] {
  // With more people than cards, the last ones share theirs.
  const groups = [...people.slice(0, maxCards - 1).map((person) => [person]), people.slice(maxCards - 1)].filter((group) => group.length > 0);
  const build = () => groups.map((group) => group.map(describePerson).join("\n\n"));
  const fits = (cards: readonly string[]) =>
    cards.every((card) => card.length <= MAX_DESCRIPTION_LENGTH && countPieces(card) <= MAX_PIECES)
    && cards.reduce((sum, card) => sum + card.length, 0) <= maxLength;
  let growing = [...people];
  while (growing.length > 0) {
    growing = growing.filter((person) => {
      if (person.shown === person.threads.length) return false;
      person.shown += 1;
      if (fits(build())) return true;
      person.shown -= 1;
      return false;
    });
  }
  return build();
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

/** From `scripts/draw-age-icons.py`. Copilot is closed after 20 minutes without use, so older ones are never green. */
const MINUTE_ICONS = [45, 30, 20, 15, 10, 5];
const OLDEST_GREEN_MINUTES = 20;

/** Our own square that says when a thread was last used, like [8h], green while Copilot is still running. Null without one. */
export function ageIcon(iso: string, isRunning: boolean, emojis: ReadonlyMap<string, string>, nowMs = Date.now()): string | null {
  const minutes = Math.floor((nowMs - Date.parse(iso)) / 60_000);
  if (Number.isNaN(minutes)) return null;
  if (minutes < 60) {
    const shown = MINUTE_ICONS.find((icon) => icon <= minutes) ?? 5;
    return emojis.get(`${isRunning && shown <= OLDEST_GREEN_MINUTES ? "warm" : "age"}_${shown}m`) ?? null;
  }
  const days = Math.floor(minutes / 1_440);
  return emojis.get(days > 9 ? "age_old" : days > 0 ? `age_${days}d` : `age_${Math.floor(minutes / 60)}h`) ?? null;
}

/** One message: the "Users & Threads" title, then a card for each person. */
export function buildUsersCards(input: UsersCardsInput): DiscordEmbed[] {
  const { users, threads, contexts, emojis, usageByUser, creditsBySession, runtimeOf } = input;

  const staysOpen = (t: PersistedThreadSession) => Boolean(t.pinned) || input.isScheduled(t.thread_id);
  // Its time only changes when a reply ends, so a working one would be sorted by the reply before.
  const isWorkingIn = (t: PersistedThreadSession) => Boolean(runtimeOf(t.thread_id)?.busy);
  const openThreads = threads
    .filter((t) => !t.archived || staysOpen(t))
    .sort((a, b) =>
      Number(staysOpen(b)) - Number(staysOpen(a))
      || Number(isWorkingIn(b)) - Number(isWorkingIn(a))
      || b.last_used_at.localeCompare(a.last_used_at));

  const listedModels = new Set(input.availableModels.map((m) => m.toLowerCase()));
  const missingMark = (model: string | null | undefined) =>
    model && listedModels.size > 0 && !listedModels.has(model.toLowerCase()) ? " ⚠️" : "";
  const contextOf = ({ session_id }: { session_id?: string | null }) => contexts?.get(session_id ?? "");

  const column = creditsBySession ? formatCreditsColumn(openThreads.map((t) => creditsBySession[t.session_id ?? ""] ?? 0)) : [];
  const credits = new Map(column.map((text, i) => [openThreads[i], text]));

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
    const credits = used && (used.aiCredits > 0 || used.apiCalls > 0) ? ` · \`${formatCompactNumber(used.aiCredits)} ${CREDITS}\`` : "";
    const context = contextOf(user) ? ` · ${describeContext(contextOf(user))}` : "";
    return `${icon} <@${user.user_id}> ${user.role === "admin" ? "👑" : "👤"} — ${badge}${missing}${credits}${context}`;
  };

  /** Shows the model only if it's set up differently from its owner's main chat. */
  const describeThread = (thread: PersistedThreadSession, owner: User): string => {
    const runtime = runtimeOf(thread.thread_id);
    const isRunning = Boolean(runtime?.connected);
    const age = runtime?.busy ? "⚡" : ageIcon(thread.last_used_at, isRunning, emojis);
    const icon = age ?? (isRunning ? "🟢" : "⚪");
    const main = { model: owner.model ?? null, effort: owner.reasoning_effort ?? null, tier: owner.context_tier ?? null };
    const model = thread.model !== undefined ? thread.model : main.model;
    const effort = thread.reasoning_effort !== undefined ? thread.reasoning_effort : main.effort;
    const tier = thread.context_tier !== undefined ? thread.context_tier : main.tier;
    const isCustom = model !== main.model || effort !== main.effort || tier !== main.tier;
    const badge = isCustom
      ? ` ${formatModelBadge({ model, reasoningEffort: effort, contextTier: tier, emojiMap: emojis })}${missingMark(model)}`
      : "";
    const schedules = input.isScheduled(thread.thread_id) ? ` \`${SCHEDULED}\`` : "";
    const jobs = input.hasBackgroundJobs(thread.thread_id) ? ` \`${BACKGROUND_JOB}\`` : "";
    const context = contexts?.size ? `${describeContext(contextOf(thread), credits.get(thread))} ` : "";
    // Only until the icons are uploaded.
    const time = age ? "" : ` \`${formatAge(thread.last_used_at)}\``;
    return `${icon} ${context}<#${thread.thread_id}>${badge}${schedules}${jobs}${time}`;
  };

  const sandboxes = new Map(input.sandboxes.map(({ userId, usage }) => [userId, describeSandbox(usage, emojis)]));
  const people = users.map((user): Person => ({
    heading: [describeUser(user), ...(sandboxes.get(user.user_id)?.lines ?? [])].join("\n"),
    threads: openThreads.filter((t) => t.owner_user_id === user.user_id).map((thread) => describeThread(thread, user)),
    shown: 0,
  }));

  const fullestSandbox = Math.max(0, ...[...sandboxes.values()].map(({ fullness }) => fullness));
  const isWorking = users.some((u) => u.busy) || openThreads.some(isWorkingIn);
  const color = users.some((u) => u.model_outage) || fullestSandbox >= 0.9
    ? COLORS.degraded
    : fullestSandbox >= 0.75
      ? COLORS.warn
      : isWorking
        ? COLORS.active
        : COLORS.ok;

  const [title] = toEmbeds({ title: "Users & Threads", color });
  const cards = people.length > 0
    ? fillCards(people, MAX_CARDS - 1, MAX_CARDS_LENGTH - title.description!.length)
    : ["No users configured."];
  return [title, ...cards.map((description) => ({ description, color }))];
}
