import type { CopilotBridgeDiscordClient } from "../bridge/helpers.js";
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

  stop(): void {
    this.stopped = true;
    this.owed.stop();
    for (const timer of this.noticeTimers) clearTimeout(timer);
    this.noticeTimers.clear();
  }
}
