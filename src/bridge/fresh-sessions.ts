import { can } from "../access/policy.js";
import { readSessionStore } from "../dashboard/copilot-usage.js";
import type { JobManager } from "../jobs/job-manager.js";
import { type DiscordTextMarker, readPrompt } from "../replies/discord-text.js";
import type { Chat, PromptItem } from "./chat.js";
import type { BridgeStore } from "./store.js";

const HOUR_MS = 3_600_000;
/** After this long, the cache at the model's provider is always gone, and it's nearly always about something new. */
const PAUSE_MS = 4 * HOUR_MS;
/** Smaller chats cost little to read again. */
const MIN_TOKENS = 60_000;
const KEPT_MESSAGES = 5;
/** Enough turns to find those in, as some have no text. */
const READ_TURNS = 20;
const MAX_QUESTION_LENGTH = 500;
const MAX_ANSWER_LENGTH = 1_000;

/** A session that replaced another one. */
export interface StartedOver {
  session_id: string;
  previous_session_id: string;
  pause: string;
  /** It has its first message, so it only has to be mentioned under an answer. */
  sent?: boolean;
}

interface Conversation {
  messages: string;
  /** The oldest message in `messages`. */
  oldest: { channelId: string; messageId: string } | null;
}

interface SavedTurn {
  user_message: string | null;
  assistant_response: string | null;
}

export interface FreshSessionsDeps {
  readonly store: BridgeStore;
  /** Copilot's records of all sessions. */
  readonly sessionStorePath: string;
  jobs(): JobManager | null;
  log(message: string): void;
}

const shorten = (text: string, maxLength: number) => (text.length > maxLength ? `${text.slice(0, maxLength)}…` : text);

function describePause(ms: number): string {
  const hours = Math.floor(ms / HOUR_MS);
  return hours < 48 ? `${hours} hours` : `${Math.floor(hours / 24)} days`;
}

/**
 * Starts main chats over after a long pause. Their whole conversation would be read again at full price, for what is
 * nearly always a new topic. Threads have one topic, so they're left alone.
 */
export class FreshSessions {
  /** By chat, until an answer mentions it. */
  private readonly startedOver: Map<string, StartedOver>;

  constructor(private readonly deps: FreshSessionsDeps) {
    this.startedOver = new Map(Object.entries(deps.store.readStartedOver()));
  }

  /** Call it right before a message is sent. It may get a new session. */
  async prepare(chat: Chat, { event }: PromptItem, jobRequestId: string | null, now = Date.now()): Promise<void> {
    const { sessionId } = chat;
    if (this.current(chat)) return;
    if (chat.thread || !sessionId || event.reply_to_message_id || event.referenced_message || event.forwarded?.length) return;
    try {
      const last = await this.readLastStep(sessionId);
      if (!last || last.tokens < MIN_TOKENS || now - last.at < PAUSE_MS) return;
      if (this.deps.jobs()?.hasUnfinished(chat.key, jobRequestId)) return;
      const pause = describePause(now - last.at);
      const next = await chat.worker.resetSession();
      if (next === sessionId) return;
      this.startedOver.set(chat.key, { session_id: next, previous_session_id: sessionId, pause });
      this.save();
      chat.useSession(next);
      this.deps.log(`${chat.label} Started over after ${pause} (${last.tokens} tokens): Copilot session ${sessionId} -> ${next}`);
    } catch (err) {
      // The old session still works, it only costs more.
      this.deps.log(`${chat.label} Couldn't start over: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The end of the previous session, for the new one's first prompt. */
  async describe(chat: Chat, marker: DiscordTextMarker): Promise<string | null> {
    const startedOver = this.current(chat);
    if (!startedOver || startedOver.sent) return null;
    const { pause } = startedOver;
    const { messages, oldest } = await this.readConversation(startedOver.previous_session_id);
    const readsEverywhere = can({ userId: chat.person.userId, role: chat.access.role }, "teto.api");
    const from = oldest ? `, going back from message ${oldest.messageId}${readsEverywhere ? ` in channel ${oldest.channelId}` : ""}` : "";
    return [
      `This is a new session. The one before it was long and ended ${pause} ago, so it isn't continued, to save credits. ` +
        `${messages ? "earlier has its last messages, as information. " : ""}If request seems to be about something you don't have here, ` +
        `first read older messages with ${readsEverywhere ? "discord-get_messages" : "sandbox-read_channel"}${from}. ` +
        "Don't do that if request is clear on its own. Never guess what they meant, and don't mention any of this unless they ask.",
      ...(messages ? [marker.wrap("earlier", messages)] : []),
    ].join("\n\n");
  }

  /** Copilot has the message, so the session remembers the rest itself. */
  sent(chat: Chat): void {
    const startedOver = this.current(chat);
    if (!startedOver || startedOver.sent) return;
    startedOver.sent = true;
    this.save();
  }

  /** A line for under the next answer, if the person doesn't know yet that their chat started over. */
  footnote(chat: Chat): string | undefined {
    const startedOver = this.current(chat);
    return startedOver && `Started fresh after ${startedOver.pause}.`;
  }

  /** An answer had the line. */
  mentioned(chat: Chat): void {
    if (this.startedOver.delete(chat.key)) this.save();
  }

  /** Not if the chat was reset in the meantime. */
  private current(chat: Chat): StartedOver | undefined {
    const startedOver = this.startedOver.get(chat.key);
    return startedOver?.session_id === chat.sessionId ? startedOver : undefined;
  }

  private save(): void {
    this.deps.store.saveStartedOver(Object.fromEntries(this.startedOver));
  }

  private async readLastStep(sessionId: string): Promise<{ tokens: number; at: number } | null> {
    return readSessionStore(this.deps.sessionStorePath, (db) => {
      const step = db.prepare(
        `SELECT initiator, input_tokens AS tokens, created_at AS at FROM assistant_usage_events
         WHERE session_id = ? AND COALESCE(agent_id, '') = '' AND input_tokens > 0 ORDER BY id DESC LIMIT 1`,
      ).get(sessionId) as { initiator: string | null; tokens: number; at: string } | undefined;
      // Summarizing reads all of it, but leaves it small.
      if (!step || step.initiator === "compaction") return null;
      return { tokens: step.tokens, at: Date.parse(step.at) };
    });
  }

  private async readConversation(sessionId: string): Promise<Conversation> {
    const turns = await readSessionStore(this.deps.sessionStorePath, (db) =>
      db.prepare("SELECT user_message, assistant_response FROM turns WHERE session_id = ? ORDER BY turn_index DESC LIMIT ?")
        .all(sessionId, READ_TURNS) as unknown as SavedTurn[]).catch((err) => {
      this.deps.log(`Couldn't read the last messages of session ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    const messages = (turns ?? []).reverse().flatMap(({ user_message: prompt, assistant_response: answer }) => {
      // Null when Teto asked by itself, such as after a background job.
      const saved = readPrompt(prompt ?? "");
      const place = saved?.channelId && saved.messageId ? { channelId: saved.channelId, messageId: saved.messageId } : null;
      const question = saved && (saved.request || `(about this message: ${saved.quote?.text ?? ""})`);
      return [
        ...(question ? [{ place, text: `They wrote: ${shorten(question, MAX_QUESTION_LENGTH)}` }] : []),
        ...(answer?.trim() ? [{ place, text: `You answered: ${shorten(answer.trim(), MAX_ANSWER_LENGTH)}` }] : []),
      ];
    }).slice(-KEPT_MESSAGES);
    return { messages: messages.map(({ text }) => text).join("\n\n"), oldest: messages.find(({ place }) => place)?.place ?? null };
  }
}
