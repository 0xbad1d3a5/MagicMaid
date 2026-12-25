import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { CopilotBridgeDiscordClient } from "../bridge/helpers.js";
import { MAX_MESSAGE_LENGTH } from "../discord/rest-client.js";
import { isTemporary, validId } from "./owed-answers.js";

const DEFAULT_EMOJI = "⏳";
const MOVE_DELAY_MS = 1_000;
const STOP_TIMEOUT_MS = 5_000;

/** Something Teto is doing for someone right now. */
export interface Activity {
  readonly channelId: string;
  readonly userId: string;
  readonly text: string;
  /** Shown instead of the hourglass. */
  readonly emoji?: string;
  /** Smaller lines below it. */
  readonly details?: readonly string[];
  /** The message it's about. */
  readonly question: { readonly guildId: string | null; readonly messageId: string };
}

export interface StatusBoardDeps {
  readonly client: Pick<CopilotBridgeDiscordClient, "sendMessage" | "editMessage" | "deleteMessage">;
  readonly store: { readStatusMessages(): Record<string, string[]>; saveStatusMessages(messages: Record<string, string[]>): void };
  /** How often it's checked. 0 turns it off. */
  readonly intervalMs: number;
  readonly moveDelayMs?: number;
  readonly emoji?: string;
  activities(): readonly Activity[];
  /** Threads belong to one person, so nobody has to be named there. */
  isThread(channelId: string): boolean;
  log(message: string): void;
}

interface Channel {
  /** Status messages that still exist. The last one is in use, and the others have to go. */
  messages: string[];
  text: string;
  /** A status message that Discord hasn't confirmed. It may exist. */
  unconfirmed: { readonly nonce: string; readonly text: string } | null;
  /** The newest message from anyone. */
  newest: string | null;
  updating: boolean;
  again: boolean;
  moveTimer: ReturnType<typeof setTimeout> | null;
  failing: boolean;
}

/** Recognized by its text, because Discord can show a status message before it confirms its ID. */
export const isStatusText = (text: string, config: { progressEmoji?: string; progressIntroEmoji?: string }) =>
  [DEFAULT_EMOJI, config.progressEmoji, config.progressIntroEmoji].some((emoji) => emoji && text.trimStart().startsWith(emoji));

const isNewer = (id: string, than: string) => id.length - than.length || id.localeCompare(than);

/**
 * One message per channel that says what Teto is doing there, always at the bottom. Nothing reports when it starts or
 * ends: this compares what should be shown with what is, and corrects it. So it can't be left behind.
 */
export class StatusBoard {
  private channels: Map<string, Channel> | null = null;
  private readonly updates = new Set<Promise<void>>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly interval: ReturnType<typeof setInterval> | null = null;
  private scheduled = false;
  private ready = false;
  private stopped = false;

  constructor(private readonly deps: StatusBoardDeps) {
    if (deps.intervalMs <= 0) return;
    this.interval = setInterval(() => this.updateAll(), deps.intervalMs);
    this.interval.unref();
  }

  /** Read on first use, because the previous process writes it until this one takes over. */
  private get known(): Map<string, Channel> {
    if (!this.channels) {
      this.channels = new Map();
      for (const [id, messages] of Object.entries(this.deps.store.readStatusMessages())) this.open(id).messages = messages;
    }
    return this.channels;
  }

  private open(channelId: string): Channel {
    let channel = this.known.get(channelId);
    if (!channel) {
      channel = { messages: [], text: "", unconfirmed: null, newest: null, updating: false, again: false, moveTimer: null, failing: false };
      this.known.set(channelId, channel);
    }
    return channel;
  }

  private save(): void {
    if (this.stopped) return;
    const messages = [...this.known].filter(([, channel]) => channel.messages.length > 0).map(([id, channel]) => [id, channel.messages]);
    this.deps.store.saveStatusMessages(Object.fromEntries(messages));
  }

  /** What a previous process left running is known now, so its other status messages can go. */
  start(): void {
    this.ready = true;
    this.refresh();
  }

  /** Something may have changed. */
  refresh(delayMs = 0): void {
    if (this.stopped || !this.interval) return;
    if (delayMs > 0) {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        this.refresh();
      }, delayMs);
      timer.unref();
      this.timers.add(timer);
      return;
    }
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.updateAll();
    });
  }

  /** Any new message, from anyone. If it's below the status message, that moves down. */
  noticed(channelId: string, messageId: string): void {
    const channel = this.interval && !this.stopped ? this.known.get(channelId) : undefined;
    if (!channel || channel.messages.includes(messageId)) return;
    if (!channel.newest || isNewer(messageId, channel.newest) > 0) channel.newest = messageId;
    // Several messages in a row move it once.
    channel.moveTimer ??= setTimeout(() => {
      channel.moveTimer = null;
      this.update(channelId);
    }, this.deps.moveDelayMs ?? MOVE_DELAY_MS).unref();
  }

  /** Waits for changes that are being made. */
  async settle(): Promise<void> {
    await Promise.resolve();
    while (this.updates.size > 0) await Promise.all(this.updates);
  }

  /** Leaves the messages for the next process. Wait for it, so one that's being posted isn't left behind. */
  stop(): Promise<void> {
    this.stopped = true;
    if (this.interval) clearInterval(this.interval);
    for (const timer of this.timers) clearTimeout(timer);
    for (const { moveTimer } of this.channels?.values() ?? []) if (moveTimer) clearTimeout(moveTimer);
    return Promise.race([this.settle(), sleep(STOP_TIMEOUT_MS, undefined, { ref: false })]);
  }

  private updateAll(): void {
    if (this.stopped) return;
    const channelIds = new Set([...this.known.keys(), ...this.deps.activities().map((activity) => activity.channelId)]);
    for (const channelId of channelIds) this.update(channelId);
  }

  private update(channelId: string): void {
    if (this.stopped) return;
    const channel = this.open(channelId);
    channel.again = true;
    if (channel.updating) return;
    channel.updating = true;
    const update = this.run(channelId, channel);
    this.updates.add(update);
    void update.finally(() => this.updates.delete(update));
  }

  private async run(channelId: string, channel: Channel): Promise<void> {
    try {
      while (channel.again && !this.stopped) {
        channel.again = false;
        await this.correct(channelId, channel);
      }
    } catch (err) {
      this.deps.log(`Status message in ${channelId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    channel.updating = false;
    if (channel.messages.length === 0 && !channel.unconfirmed && !channel.moveTimer && !this.render(channelId)) this.known.delete(channelId);
  }

  private render(channelId: string): string {
    const named = !this.deps.isThread(channelId);
    let text = "";
    for (const { userId, emoji, text: what, question, details = [], channelId: where } of this.deps.activities()) {
      if (where !== channelId) continue;
      const link = question.guildId && validId(question.messageId)
        ? ` [💬](<https://discord.com/channels/${question.guildId}/${channelId}/${question.messageId}>)`
        : "";
      const lines = [
        `${emoji ?? (this.deps.emoji?.trim() || DEFAULT_EMOJI)} ${named ? `<@${userId}> · ` : ""}${what}${link}`,
        ...details.map((detail) => `-# ${detail}`),
      ].join("\n");
      if (text.length + 1 + lines.length > MAX_MESSAGE_LENGTH) break;
      text += `${text && "\n"}${lines}`;
    }
    return text;
  }

  private async correct(channelId: string, channel: Channel): Promise<void> {
    const { client } = this.deps;
    const text = this.render(channelId);
    const current = channel.messages.at(-1);
    if (!text && !this.ready && !channel.text && !channel.unconfirmed) return;

    const isCovered = Boolean(current && channel.newest && isNewer(channel.newest, current) > 0);
    let mustPost = Boolean(channel.unconfirmed || (text && (!current || isCovered)));
    if (text && current && !mustPost && text !== channel.text) {
      // Refused if someone deleted it or the thread is archived. Posting works then.
      const refused = () => void (mustPost = true);
      const edited = await this.attempt(channelId, channel, () => client.editMessage(channelId, current, text, { repliedUser: false }), refused);
      if (edited) channel.text = text;
      else if (!mustPost) return;
    }
    if (mustPost && !(await this.post(channelId, channel, text))) return;
    if (!text) channel.text = "";

    for (const id of text ? channel.messages.slice(0, -1) : [...channel.messages]) {
      const gone = () => {
        channel.messages = channel.messages.filter((other) => other !== id);
        this.save();
      };
      if (await this.attempt(channelId, channel, async () => (await client.deleteMessage?.(channelId, id), true), gone)) gone();
    }
  }

  /**
   * Posts it, or finds out whether the unconfirmed one was posted: with the same nonce, Discord returns the message it
   * already has. The next check corrects its text.
   */
  private async post(channelId: string, channel: Channel, text: string): Promise<boolean> {
    const { client } = this.deps;
    const sending = (channel.unconfirmed ??= { nonce: randomUUID().slice(0, 23), text });
    const options = { silent: true, repliedUser: false, suppressEmbeds: true, nonce: sending.nonce, retry: false };
    const id = await this.attempt(channelId, channel, async () => {
      try {
        return (await client.sendMessage(channelId, sending.text, options)).id;
      } catch (err) {
        if (!isTemporary(err)) channel.unconfirmed = null;
        throw err;
      }
    });
    if (!id) return false;
    channel.unconfirmed = null;
    if (this.stopped) {
      await client.deleteMessage?.(channelId, id).catch(() => {});
      return false;
    }
    channel.messages.push(id);
    channel.text = sending.text;
    channel.again ||= sending.text !== text;
    this.save();
    return true;
  }

  /** Null if it failed. Discord having problems is no reason to give up, so the next check tries again. */
  private async attempt<T>(channelId: string, channel: Channel, action: () => Promise<T>, refused?: () => void): Promise<T | null> {
    try {
      const result = await action();
      channel.failing = false;
      return result;
    } catch (err) {
      if (!isTemporary(err) && refused) refused();
      else if (!channel.failing) {
        channel.failing = true;
        this.deps.log(`Couldn't update the status message in ${channelId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      return null;
    }
  }
}
