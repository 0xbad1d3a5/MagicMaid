import type { CopilotBridgeDiscordClient } from "../bridge/helpers.js";
import type { ActiveTurn } from "../bridge/chat.js";
import type { BridgeStore } from "../bridge/store.js";
import { OwedAnswers, type OwedAnswersDeps } from "./owed-answers.js";
import type { RenderedTableFile, TablePngRenderer } from "./tables.js";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface OutboxDeps {
  readonly client: CopilotBridgeDiscordClient;
  readonly store: Pick<BridgeStore, "readOwedAnswers" | "saveOwedAnswers">;
  readonly typingIntervalMs: number;
  readonly noticeLifetimeMs: number;
  readonly renderPng?: TablePngRenderer;
  readonly answerRetryDelaysMs?: readonly number[];
  readonly schedules: OwedAnswersDeps["schedules"];
  /** Nothing is being posted any more. */
  settled(): void;
  log(message: string): void;
}

/** Posts to Discord. Answers go through `owed`, which makes sure they arrive. */
export class Outbox {
  readonly owed: OwedAnswers;
  private readonly noticeTimers = new Set<ReturnType<typeof setTimeout>>();
  private stopped = false;

  constructor(private readonly deps: OutboxDeps) {
    const { client, store, renderPng, answerRetryDelaysMs: retryDelaysMs, schedules, settled, log } = deps;
    this.owed = new OwedAnswers({ client, store, renderPng, retryDelaysMs, schedules, settled, log });
  }

  /** Returns the message's ID, or null if it couldn't be sent. */
  async send(
    channelId: string,
    content: string,
    replyToMessageId?: string,
    files?: RenderedTableFile[],
    pingMentions = true,
  ): Promise<string | null> {
    try {
      const sent = await this.deps.client.sendMessage(channelId, content, {
        replyToMessageId,
        ...(pingMentions ? {} : { repliedUser: false }),
        suppressEmbeds: true,
        files: files && files.length > 0 ? files : undefined,
      });
      return sent.id;
    } catch (err) {
      this.deps.log(`Failed to post Discord reply: ${errorText(err)}`);
      return null;
    }
  }

  async edit(channelId: string, messageId: string, content: string): Promise<boolean> {
    try {
      await this.deps.client.editMessage(channelId, messageId, content, { suppressEmbeds: true });
      return true;
    } catch (err) {
      this.deps.log(`Failed to edit message ${messageId}: ${errorText(err)}`);
      return false;
    }
  }

  private async delete(channelId: string, messageId: string, what: string): Promise<boolean> {
    if (!this.deps.client.deleteMessage) return false;
    try {
      await this.deps.client.deleteMessage(channelId, messageId);
      return true;
    } catch (err) {
      this.deps.log(`Failed to delete ${what}: ${errorText(err)}`);
      return false;
    }
  }

  /** Deletes a message, or says why it's stale if it can't be deleted. */
  private async retire(channelId: string, messageId: string, what: string, note: string): Promise<boolean> {
    if (await this.delete(channelId, messageId, what)) return true;
    try {
      await this.deps.client.editMessage(channelId, messageId, note);
      return true;
    } catch (err) {
      this.deps.log(`Failed to edit ${what}: ${errorText(err)}`);
      return false;
    }
  }

  react(channelId: string, messageId: string, emoji: string): void {
    void this.deps.client.addReaction(channelId, messageId, emoji).catch(() => {});
  }

  /** Shows Teto as typing until the returned function is called. */
  startTyping(channelId: string): () => void {
    const trigger = () => void this.deps.client.triggerTyping(channelId).catch(() => {});
    trigger();
    const timer = setInterval(trigger, this.deps.typingIntervalMs);
    return () => clearInterval(timer);
  }

  /** Deletes a short-lived notice after a few seconds. */
  deleteSoon(channelId: string, messageId: string): void {
    if (this.deps.noticeLifetimeMs <= 0 || !this.deps.client.deleteMessage || this.stopped) return;
    const timer = setTimeout(() => {
      this.noticeTimers.delete(timer);
      void this.deps.client.deleteMessage!(channelId, messageId).catch(() => {});
    }, this.deps.noticeLifetimeMs);
    timer.unref();
    this.noticeTimers.add(timer);
  }

  /** Removes the progress message of a reply that was stopped. */
  async dismissProgress(turn: ActiveTurn): Promise<void> {
    const messageId = await turn.progress.dismiss();
    if (!messageId) return;
    await this.retire(turn.channelId, messageId, `interrupted progress message ${messageId}`, "⚠️ Interrupted.");
    this.owed.forget(messageId);
  }

  /** Removes the progress message of a reply that isn't posted as text. */
  async discardProgress(channelId: string, messageId: string | null): Promise<void> {
    if (!messageId) return;
    await this.deps.client.deleteMessage?.(channelId, messageId).catch(() => {});
    this.owed.forget(messageId);
  }

  /** Posts what a previous process still owed, and removes its leftover progress messages. Returns how many it removed. */
  async finishLeftovers(isHandled: ((messageId: string) => boolean) | null): Promise<number> {
    let cleaned = 0;
    for (const { channel_id, message_id } of await this.owed.resume(isHandled)) {
      const what = `stranded progress message ${message_id}`;
      if (await this.retire(channel_id, message_id!, what, "⚠️ Interrupted by server restart.")) cleaned += 1;
      this.owed.forget(message_id!);
    }
    if (cleaned > 0) this.deps.log(`Cleaned up ${cleaned} stranded progress message(s) from previous run`);
    return cleaned;
  }

  stop(): void {
    this.stopped = true;
    this.owed.stop();
    for (const timer of this.noticeTimers) clearTimeout(timer);
    this.noticeTimers.clear();
  }
}
