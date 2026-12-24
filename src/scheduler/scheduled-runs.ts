import { randomUUID } from "node:crypto";
import type { FinishedTurn } from "../replies/delivery.js";
import type { Outbox } from "../replies/outbox.js";
import type { AnsweredSchedule, PostedResult } from "../replies/owed-answers.js";
import type { Chat, QueueItem } from "../bridge/chat.js";
import type { Chats } from "../bridge/chats.js";
import { stripThreadPinPrefix, type CopilotBridgeDiscordClient, type PromptScheduledContext } from "../bridge/helpers.js";
import type { ThreadController } from "../bridge/threads.js";
import { readTurnCredits, resolveSessionStoreDbPath } from "../dashboard/copilot-usage.js";
import type { DiscordEventRecord } from "../discord/events.js";
import { MAX_MESSAGE_LENGTH } from "../discord/rest-client.js";
import { isModelUnavailableReplyText } from "../models/model-health.js";
import { formatMetric, parseReview, PLAN_MARKER, SCHEDULE_NO_REPLY, type RunMetric } from "./automation.js";
import { prepareRun, validateReview } from "./collectors.js";
import type { PromptDispatch, ScheduledTask, Scheduler } from "./scheduler.js";

const QUIET_POST = { silent: true, repliedUser: false, suppressEmbeds: true } as const;
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface ScheduledRunsDeps {
  readonly client: CopilotBridgeDiscordClient;
  readonly outbox: Outbox;
  readonly chats: Chats;
  readonly threads: ThreadController;
  readonly maxQueueSize: number;
  readonly baseEnv: NodeJS.ProcessEnv;
  scheduler(): Scheduler | null;
  refreshCatalog(chat: Chat): Promise<{ availableModels: string[]; lastError: string | null }>;
  redact(text: string): string;
  isStopped(): boolean;
  log(message: string): void;
}

/** Runs scheduled tasks in their chat, and reports how they went. */
export class ScheduledRuns {
  constructor(private readonly deps: ScheduledRunsDeps) {}

  /** A task that only posts a message. */
  async sendMessage(task: ScheduledTask): Promise<void> {
    if (this.deps.isStopped()) return;
    if (task.thread_id) await this.reopenThread(task.thread_id);
    const sent = await this.deps.client.sendMessage(task.channel_id, task.payload);
    if (task.dm_owner === false) return;
    await this.notifyOwner({
      ownerUserId: task.owner_user_id,
      taskName: task.name,
      guildId: task.guild_id,
      channelId: task.channel_id,
      messageId: sent.id,
      excerpt: task.payload,
    });
  }

  /** Queues a task's prompt in its chat, without interrupting anything. */
  async start(task: PromptDispatch): Promise<{ queuedPromptId: string }> {
    if (this.deps.isStopped()) throw new Error("CopilotBridge is stopped.");
    const context: PromptScheduledContext = {
      taskId: task.id,
      taskName: task.name,
      ownerUserId: task.owner_user_id,
      guildId: task.guild_id,
      dmOwner: task.dm_owner !== false,
    };
    try {
      const chat = this.chatFor(task);
      const event = scheduledEvent(task);
      chat.send({
        kind: "prompt",
        event,
        cleanedText: task.payload,
        labels: { schedule: task.name, schedule_id: task.id },
        ...(chat.threadId ? { threadId: chat.threadId } : {}),
        scheduledContext: {
          ...context,
          run: {
            started: Date.now(),
            scheduledAt: task.scheduledAt ?? Date.now(),
            mode: "model",
            review: Boolean(task.review),
            recurring: task.schedule_kind !== "once",
          },
        },
      });
      return { queuedPromptId: event.id };
    } catch (err) {
      const reason = this.deps.redact(errorText(err)).slice(0, 300);
      await this.fail(context, task.channel_id, undefined, null, reason);
      throw new Error(reason);
    }
  }

  private chatFor(task: PromptDispatch): Chat {
    const { chats, threads, maxQueueSize } = this.deps;
    if (!chats.people.has(task.owner_user_id)) {
      throw new Error(`Owner ${task.owner_user_id} is not configured in CopilotBridge.`);
    }
    const entry = task.thread_id
      ? (threads.sessions.get(task.thread_id) ??
        threads.ensureThreadSession(
          task.thread_id,
          task.guild_id ?? "",
          task.parent_channel_id ?? task.thread_id,
          task.owner_user_id,
          { name: task.name, type: 11, archived: false },
        ))
      : null;
    if (entry && entry.owner_user_id !== task.owner_user_id) throw new Error("Schedule owner or target changed before execution.");
    const chat = chats.for(task.owner_user_id, entry);
    if (!chat.hasRoom(maxQueueSize)) {
      throw new Error(`${entry ? "Thread" : "User"} queue is full (${maxQueueSize} pending).`);
    }
    return chat;
  }

  /** Reports prompts that were dropped from a queue, and tells the scheduler about ones that were restored. */
  dropped(items: readonly QueueItem[]): void {
    for (const item of items) {
      if (item.kind === "prompt" && item.scheduledContext) {
        void this.fail(item.scheduledContext, item.event.channel_id, item.event.id, null, "Cancelled while queued.");
      }
    }
  }

  restored(items: readonly QueueItem[]): void {
    for (const item of items) {
      if (item.kind === "prompt" && item.scheduledContext) this.resumed(item.scheduledContext, item.event.id);
    }
  }

  resumed(context: PromptScheduledContext, promptId: string): void {
    this.deps.scheduler()?.resumePrompt(context.taskId, promptId);
  }

  /** Runs a recurring task's own check first. Returns null when the task no longer applies. */
  async prepare(
    chat: Chat,
    context: PromptScheduledContext,
    channelId: string,
    signal: AbortSignal,
  ): Promise<{ reply?: string; instructions?: string } | null> {
    const run = context.run;
    if (!run) return {};
    run.started = Date.now();
    const task = this.deps.scheduler()?.getTask(context.taskId);
    if (!task && run.recurring) return null;
    if (!task || task.schedule_kind === "once") return {};
    if (
      task.owner_user_id !== chat.person.userId ||
      task.channel_id !== channelId ||
      !this.deps.threads.isAllowedParentOrChannel(task.channel_id, task.parent_channel_id)
    ) {
      throw new Error("Schedule owner or target changed before execution.");
    }
    const prepared = await prepareRun(task, run, {
      permissions: chat.person.permissions,
      signal,
      catalog: async () => {
        const catalog = await this.deps.refreshCatalog(chat);
        if (catalog.lastError) throw new Error(catalog.lastError);
        return catalog.availableModels;
      },
    });
    if (this.deps.isStopped() || !this.deps.scheduler()?.getTask(task.id)) return null;
    // Only the decision and state digest are needed to resume delivery after a restart.
    if (run.observation) delete run.observation.data;
    return { reply: prepared.reply, ...(prepared.instructions ? { instructions: this.deps.redact(prepared.instructions) } : {}) };
  }

  /** Extra instructions for a run that also reviews how its task works. */
  reviewNote(context: PromptScheduledContext | undefined): string {
    return context?.run?.review
      ? `\nThis is a review run: even for ${SCHEDULE_NO_REPLY}, append the required private ${PLAN_MARKER} line. Only the result before it is delivered.`
      : "";
  }

  /** Decides what a finished run posts. Returns null when it's already dealt with: failed, or nothing to report. */
  async settle(context: PromptScheduledContext, turn: FinishedTurn, answer: string, timeoutMessage: string): Promise<string | null> {
    const { chat, channelId, triggerMessageId, progressMessageId, timedOut } = turn;
    const run = context.run;
    let text = answer;
    const fail = async (reason: string, progressId: string | null = progressMessageId) => {
      await this.fail(context, channelId, triggerMessageId, progressId, reason);
      return null;
    };
    if (run && !timedOut && (run.review || text.includes(PLAN_MARKER))) {
      const task = this.deps.scheduler()?.getTask(context.taskId);
      try {
        text =
          run.review && task
            ? await validateReview(task, run, text, {
                permissions: chat.person.permissions,
                signal: chat.activeTurn?.abortController.signal ?? new AbortController().signal,
                catalog: async () => chat.worker.getAvailableModels(),
              })
            : parseReview(text).reply;
      } catch (err) {
        return fail(`${run.scriptError ? `${run.scriptError} ` : ""}Optimization failed: ${errorText(err)}`);
      }
    }
    const failedReply =
      isModelUnavailableReplyText(text) ||
      text === "Error: No response was returned. Send your message again to retry." ||
      /^(?:⚠️\s*)?(?:Error:\s*)?Execution failed:/i.test(text);
    const failure = timedOut
      ? timeoutMessage
      : run?.scriptError || (failedReply ? text : !text ? "Copilot returned no output." : null);
    if (failure) return fail(failure);
    if (run?.review && run.decision !== "keep") delete run.observation;
    if (run?.observation?.action === "complete" || run?.observation?.action === "notify") text = run.observation.message;
    await this.reopenThread(channelId);
    if (text !== SCHEDULE_NO_REPLY) return text;

    const ranAt = Math.floor((run?.started ?? Date.now()) / 1000);
    let receiptId: string;
    try {
      const receipt = await this.deps.client.sendMessage(
        channelId, `-# ✓ <t:${ranAt}:f> · ${context.taskName} ran. Nothing to report.`, QUIET_POST,
      );
      receiptId = receipt.id;
    } catch (err) {
      return fail(`Check ran, but the status message failed: ${errorText(err)}`, null);
    }
    await this.finish(context, channelId, triggerMessageId, null, receiptId);
    this.deps.log(`Schedule ${context.taskId} completed without notification (${triggerMessageId}).`);
    return null;
  }

  private async finish(
    context: PromptScheduledContext,
    channelId: string,
    promptId: string | undefined,
    error: string | null,
    messageId: string | null,
    excerpt?: string,
    finishedAt = Date.now(),
  ): Promise<void> {
    const run = context.run;
    const metric = run && (await this.measure(context, channelId, error ? "failed" : excerpt ? "reported" : "silent", finishedAt));
    const scheduler = this.deps.scheduler();
    const notice =
      promptId && scheduler?.finishPrompt(context.taskId, promptId, error, run && metric ? { run, metric } : undefined);
    if (!notice && !(context.dmOwner && excerpt)) return;
    const nextReview = scheduler?.getTask(context.taskId)?.automation?.reviewAt;
    const body = [
      notice,
      notice && nextReview ? `Next review: <t:${Math.floor(Date.parse(nextReview) / 1000)}:R>` : undefined,
      metric ? `Execution: ${formatMetric(metric)}` : undefined,
      context.dmOwner ? excerpt : undefined,
    ].filter(Boolean).join("\n");
    await this.notifyOwner({ ...context, channelId, messageId, excerpt: body, silent: !excerpt });
  }

  private async measure(
    context: PromptScheduledContext,
    channelId: string,
    outcome: RunMetric["outcome"],
    end: number,
  ): Promise<RunMetric> {
    const run = context.run!;
    const thread = this.deps.threads.sessions.get(channelId);
    const sessionId = thread ? thread.session_id : this.deps.chats.ifOpen(context.ownerUserId, null)?.sessionId;
    let credits: number | null = run.mode === "script" ? 0 : null;
    if (sessionId && run.mode !== "script") {
      try {
        credits = await readTurnCredits(sessionId, run.started, end, resolveSessionStoreDbPath(this.deps.baseEnv));
      } catch (err) {
        this.deps.log(`Could not meter schedule ${context.taskId}: ${String(err)}`);
      }
    }
    return { mode: run.mode, credits, durationMs: Math.max(0, end - run.started), outcome };
  }

  async fail(
    context: PromptScheduledContext,
    channelId: string,
    promptId: string | undefined,
    progressMessageId: string | null,
    reason: string,
  ): Promise<void> {
    const detail = this.deps.redact(reason).trim().slice(0, 350);
    const error = context.fallbackFrom
      ? `${context.fallbackFrom} unavailable; auto fallback failed: ${detail}`
      : detail;
    const task = this.deps.scheduler()?.getTask(context.taskId);
    const lines = [`❌ **Scheduled task failed — ${context.taskName}**`, `Reason: ${error}`];
    if (task && task.schedule_kind !== "once") {
      const next = Math.floor(Date.parse(task.next_run_at) / 1000);
      if (next > Date.now() / 1000) lines.push(`Next run: <t:${next}:f>`);
      lines.push(`Manual retry: \`!schedule run ${context.taskId}\``);
    }
    const text = lines.join("\n");
    this.deps.log(`Schedule ${context.taskId} failed: ${error}`);
    await this.reopenThread(channelId);
    await this.report(context, channelId, promptId, progressMessageId, text, error);
  }

  /** Posts how a run went. It's recorded once Discord has it. */
  report(
    context: PromptScheduledContext,
    channelId: string,
    promptId: string | undefined,
    temporaryMessageId: string | null,
    text: string,
    error: string | null = null,
  ): Promise<void> {
    const id = promptId && `schedule:${promptId}`;
    const schedule = { context, prompt_id: promptId, error };
    return this.deps.outbox.owed.post({ id, channelId, temporaryMessageId, text, schedule }).tried;
  }

  async record({ context, prompt_id, error }: AnsweredSchedule, { channelId, messageId, text, finishedAt }: PostedResult): Promise<void> {
    const undelivered = messageId ? null : "Copilot finished, but Discord could not deliver the full reply. Check before retrying.";
    await this.finish(context, channelId, prompt_id, error ?? undelivered, messageId, text, Date.parse(finishedAt));
  }

  private async reopenThread(channelId: string): Promise<void> {
    const entry = this.deps.threads.sessions.get(channelId);
    if (!entry?.archived || !this.deps.client.updateThread) return;
    try {
      await this.deps.client.updateThread(channelId, { archived: false });
    } catch (err) {
      this.deps.log(`Failed to unarchive scheduled thread ${channelId} before delivery: ${errorText(err)}`);
      return;
    }
    entry.archived = false;
    this.deps.threads.persistSessions();
  }

  private async notifyOwner(options: {
    ownerUserId: string;
    taskName: string;
    guildId?: string | null;
    channelId: string;
    messageId?: string | null;
    excerpt?: string;
    silent?: boolean;
  }): Promise<void> {
    if (this.deps.isStopped() || !this.deps.client.openDm) return;
    try {
      const dm = await this.deps.client.openDm(options.ownerUserId);
      const { guildId, channelName } = await this.describeChannel(options.channelId, options.guildId);
      const link = guildId
        ? `https://discord.com/channels/${guildId}/${options.channelId}${options.messageId ? `/${options.messageId}` : ""}`
        : `<#${options.channelId}>`;
      const header = `⏰ **${options.taskName}**`;
      const footer = channelName ? `🔗 ${link} **${channelName}**` : `🔗 ${link}`;
      const body = (options.excerpt ?? "").trim();
      const maxLength = Math.max(100, MAX_MESSAGE_LENGTH - header.length - footer.length - 8);
      const shown = body.length > maxLength ? `${body.slice(0, maxLength - 1).trimEnd()}…` : body;
      await this.deps.client.sendMessage(
        dm.channel_id,
        shown ? `${header}\n${shown}\n\n${footer}` : `${header}\n${footer}`,
        options.silent ? QUIET_POST : { suppressEmbeds: true },
      );
    } catch (err) {
      this.deps.log(
        `[user:${options.ownerUserId}] Failed to send scheduled DM notification for "${options.taskName}": ${errorText(err)}`,
      );
    }
  }

  private async describeChannel(
    channelId: string,
    preferredGuildId?: string | null,
  ): Promise<{ guildId: string | null; channelName: string | null }> {
    const valid = (id: string | null | undefined) => (id && /^\d{17,22}$/.test(id.trim()) ? id.trim() : null);
    const known = this.deps.threads.getKnownThreadInfoSync(channelId);
    let guildId = valid(preferredGuildId) ?? valid(known.entry?.guild_id ?? known.gatewayInfo?.guildId);
    let name: string | null = known.entry?.name ?? known.gatewayInfo?.name ?? null;
    if ((!guildId || !name) && this.deps.client.getChannel) {
      try {
        const channel = await this.deps.client.getChannel(channelId);
        guildId ??= valid(channel.guild_id);
        name ??= channel.name?.trim() || null;
      } catch {
        // What's already known has to do.
      }
    }
    return { guildId, channelName: name ? stripThreadPinPrefix(name) : null };
  }
}

/** Correlates the queue, scheduler and manager without creating a Discord message. */
function scheduledEvent(task: PromptDispatch): DiscordEventRecord {
  return {
    id: randomUUID(),
    guild_id: task.guild_id ?? "",
    channel_id: task.channel_id,
    author: { id: task.owner_user_id, username: `user_${task.owner_user_id}`, global_name: null, bot: false },
    content: task.payload,
    timestamp: new Date().toISOString(),
    reply_to_message_id: null,
    mentions_bot: true,
    attachments: [],
    embed_count: 0,
  };
}
