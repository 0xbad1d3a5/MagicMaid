import type { Chat } from "../bridge/chat.js";
import type { PromptScheduledContext, PromptVoiceContext } from "../bridge/helpers.js";
import { isModelUnavailableError, isModelUnavailableReplyText } from "../models/model-health.js";
import type { ScheduledRuns } from "../scheduler/scheduled-runs.js";
import type { Outbox } from "./outbox.js";
import { formatDiscordTables, type TablePngRenderer } from "./tables.js";

/** Where a reply belongs. */
export interface ReplyTarget {
  readonly chat: Chat;
  readonly channelId: string;
  readonly triggerMessageId: string;
  readonly voiceContext?: PromptVoiceContext;
  /** The answer is spoken, so it's only posted when it has something to look at. */
  readonly voiceOnly: boolean;
  readonly scheduled?: PromptScheduledContext;
  /** Copilot's turn, once it started. */
  readonly turnId?: string | null;
}

export interface FinishedTurn extends ReplyTarget {
  readonly progressMessageId: string | null;
  readonly timedOut: boolean;
  readonly text: string;
  /** Extra line below the answer, such as background jobs that are still running. */
  readonly footer: string | null;
}

export interface DeliveryDeps {
  readonly outbox: Outbox;
  readonly schedules: ScheduledRuns;
  readonly timeoutMs: number;
  readonly progressEmoji?: string;
  readonly renderPng?: TablePngRenderer;
  speak(voiceContext: PromptVoiceContext, chat: Chat, text: string): void;
  reportModelUnavailable(turn: ReplyTarget, progressMessageId: string | null, reason: string): Promise<void>;
  redact(text: string): string;
  isStopped(): boolean;
  log(message: string): void;
}

/** Turns what Copilot returned into a Discord reply. */
export class Delivery {
  constructor(private readonly deps: DeliveryDeps) {}

  /** The turn ended, but its request still waits for background work, so this isn't the answer yet. */
  async update(turn: FinishedTurn): Promise<void> {
    const text = turn.text.trim();
    if (text) {
      const label = `-# ${this.deps.progressEmoji?.trim() || "⏳"} Progress update · still working on this request`;
      await this.answer({ ...turn, text: `${label}\n${text}`, footer: null });
      return;
    }
    await this.deps.outbox.discardProgress(turn.channelId, turn.progressMessageId);
    this.count(turn.chat);
  }

  async answer(turn: FinishedTurn): Promise<void> {
    const { chat, channelId, triggerMessageId, progressMessageId, scheduled, voiceContext, voiceOnly } = turn;
    const { outbox, schedules } = this.deps;
    this.count(chat);
    chat.touch();
    if (this.deps.isStopped()) return;

    let text = this.deps.redact(turn.text.trim());
    const timeoutMessage = `Copilot timed out after ${Math.round(this.deps.timeoutMs / 1000)}s.`;
    if (scheduled) {
      const settled = await schedules.settle(scheduled, turn, text, timeoutMessage);
      if (settled === null) return;
      text = settled;
    }
    if (turn.timedOut) return this.reportFailure(turn, progressMessageId, timeoutMessage);
    if (isModelUnavailableReplyText(text)) return this.deps.reportModelUnavailable(turn, progressMessageId, text);

    chat.lastError = null;
    if (!text) {
      return this.post(turn, progressMessageId, "(Copilot completed with no text output.)");
    }

    if (voiceContext) this.deps.speak(voiceContext, chat, text);

    const intro = scheduled?.fallbackFrom
      ? `-# Used \`auto\` for this run because \`${scheduled.fallbackFrom}\` was unavailable.\n`
      : "";
    const reply = `${intro}${text}${turn.footer ? `\n${turn.footer}` : ""}`;
    if (voiceOnly && !/```|https?:\/\//i.test(text)) {
      const { pngTableCount } = await formatDiscordTables(reply, { renderPng: this.deps.renderPng });
      if (pngTableCount === 0) return outbox.discardProgress(channelId, progressMessageId);
    }
    if (scheduled) await schedules.report(scheduled, channelId, triggerMessageId, progressMessageId, reply);
    else await this.post(turn, progressMessageId, reply);
  }

  /** The turn failed before Copilot returned anything. */
  async failure(turn: ReplyTarget, progressMessageId: string | null, err: unknown): Promise<void> {
    this.count(turn.chat);
    const reason = this.deps.redact(err instanceof Error ? err.message : String(err)).slice(0, 300);
    if (turn.scheduled) {
      await this.deps.schedules.fail(turn.scheduled, turn.channelId, turn.triggerMessageId, progressMessageId, reason);
    } else if (isModelUnavailableError(reason)) {
      await this.deps.reportModelUnavailable(turn, progressMessageId, reason);
    } else {
      await this.reportFailure(turn, progressMessageId, `Failed to run Copilot: ${reason}`);
    }
  }

  private async reportFailure(turn: ReplyTarget, progressMessageId: string | null, message: string): Promise<void> {
    turn.chat.lastError = message;
    this.deps.log(`${turn.chat.label} ${message}`);
    this.deps.outbox.react(turn.channelId, turn.triggerMessageId, "❌");
    await this.post(turn, progressMessageId, `⚠️ ${message}`);
  }

  /** Doesn't wait any longer once Discord turns out to have problems, so the chat can go on. */
  private post(turn: ReplyTarget, temporaryMessageId: string | null, text: string): Promise<void> {
    const { turnId, channelId, triggerMessageId, voiceOnly } = turn;
    const replyTo = voiceOnly ? undefined : triggerMessageId;
    return this.deps.outbox.owed.post({ id: turnId, channelId, replyTo, temporaryMessageId, text }).tried;
  }

  private count(chat: Chat): void {
    chat.person.lastRunAt = new Date().toISOString();
    chat.person.processedCount += 1;
  }
}
