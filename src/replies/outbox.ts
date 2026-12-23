import type { CopilotBridgeDiscordClient } from "../bridge/helpers.js";
import type { ActiveTurn } from "../bridge/chat.js";
import type { BridgeStore } from "../bridge/store.js";
import type { PersistedProgressEntry } from "./format.js";
import type { RenderedTableFile } from "./tables.js";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface OutboxDeps {
  readonly client: CopilotBridgeDiscordClient;
  readonly store: Pick<BridgeStore, "readActiveProgress" | "persistActiveProgress">;
  readonly typingIntervalMs: number;
  readonly noticeLifetimeMs: number;
  log(message: string): void;
}

/** Posts to Discord, and keeps track of the temporary messages that have to disappear again. */
export class Outbox {
  private readonly progress = new Map<string, PersistedProgressEntry>();
  private readonly noticeTimers = new Set<ReturnType<typeof setTimeout>>();
  private stopped = false;

  constructor(private readonly deps: OutboxDeps) {}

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

  /** Posts a final reply in place of its progress message. Returns the first message's ID if all of it was posted. */
  async post(
    channelId: string,
    triggerMessageId: string | undefined,
    progressMessageId: string | null,
    chunks: string[],
    files?: RenderedTableFile[],
  ): Promise<string | null> {
    if (chunks.length === 0) return null;
    const filesFor = (index: number) => (files?.length && index === chunks.length - 1 ? files : undefined);
    let firstMessageId: string | null = null;
    let progressGone = true;

    if (progressMessageId) {
      // A fresh reply pings the user when the answer arrives. Edits never notify anyone.
      progressGone = await this.delete(channelId, progressMessageId, "progress message; falling back to in-place edit");
      if (!progressGone) {
        try {
          await this.deps.client.editMessage(channelId, progressMessageId, chunks[0], {
            suppressEmbeds: true,
            files: filesFor(0),
            replaceAttachments: true,
          });
          firstMessageId = progressMessageId;
          progressGone = true;
        } catch (err) {
          this.deps.log(`Failed to edit progress message with final reply; falling back to new reply: ${errorText(err)}`);
        }
      }
      if (progressGone) this.forgetProgress(progressMessageId);
    }

    let delivered = true;
    for (let i = firstMessageId ? 1 : 0; i < chunks.length; i++) {
      const id = await this.send(channelId, chunks[i], i === 0 ? triggerMessageId : undefined, filesFor(i));
      if (!id) delivered = false;
      if (i === 0) firstMessageId = id;
    }
    // Sending waits until Discord works again, so this can too. Otherwise the next start removes it.
    if (progressMessageId && !progressGone && (await this.delete(channelId, progressMessageId, "leftover progress message"))) {
      this.forgetProgress(progressMessageId);
    }
    return delivered ? firstMessageId : null;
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

  /** Remembers a progress message, so it's removed even if Teto crashes. `save: false` keeps the older file as is. */
  trackProgress(channelId: string, messageId: string, userId: string, save = true): void {
    this.progress.set(messageId, {
      channel_id: channelId,
      message_id: messageId,
      user_id: userId,
      started_at: new Date().toISOString(),
    });
    if (save) this.saveProgress();
  }

  forgetProgress(messageId: string): void {
    if (this.progress.delete(messageId)) this.saveProgress();
  }

  /** For channels and threads that no longer exist. */
  forgetProgressIn(isGone: (channelId: string) => boolean): void {
    const gone = [...this.progress.values()].filter((entry) => isGone(entry.channel_id));
    for (const entry of gone) this.progress.delete(entry.message_id);
    if (gone.length > 0) this.saveProgress();
  }

  private saveProgress(): void {
    this.deps.store.persistActiveProgress([...this.progress.values()]);
  }

  /** Removes the progress message of a reply that was stopped. */
  async dismissProgress(turn: ActiveTurn): Promise<void> {
    const messageId = await turn.progress.dismiss();
    if (!messageId) return;
    await this.retire(turn.channelId, messageId, `interrupted progress message ${messageId}`, "⚠️ Interrupted.");
    this.forgetProgress(messageId);
  }

  /** Removes the progress message of a reply that isn't posted as text. */
  async discardProgress(channelId: string, messageId: string | null): Promise<void> {
    if (!messageId) return;
    await this.deps.client.deleteMessage?.(channelId, messageId).catch(() => {});
    this.forgetProgress(messageId);
  }

  /** Removes progress messages left over from a previous process. */
  async cleanUpStranded(): Promise<number> {
    const stranded = this.deps.store.readActiveProgress().filter((entry) => !this.progress.has(entry.message_id));
    if (stranded.length === 0) return 0;
    let cleaned = 0;
    for (const entry of stranded) {
      const what = `stranded progress message ${entry.message_id}`;
      if (await this.retire(entry.channel_id, entry.message_id, what, "⚠️ Interrupted by server restart.")) cleaned += 1;
    }
    this.saveProgress();
    if (cleaned > 0) this.deps.log(`Cleaned up ${cleaned} stranded progress message(s) from previous run`);
    return cleaned;
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.noticeTimers) clearTimeout(timer);
    this.noticeTimers.clear();
  }
}
