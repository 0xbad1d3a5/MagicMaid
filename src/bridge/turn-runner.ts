import type { AcpTurnMetadata, AcpTurnSummary } from "../acp/acp-daemon-protocol.js";
import type { AcpPromptResult } from "../acp/copilot-acp.js";
import { AcpClientDetachedError, RemoteAcpClient, type AcpDaemonClient } from "../acp/remote-acp-client.js";
import type { CopilotBridgeConfig } from "../core/config.js";
import type { DiscordEventRecord } from "../discord/events.js";
import type { JobManager } from "../jobs/job-manager.js";
import type { ModelController } from "../models/model-controller.js";
import type { Delivery, ReplyTarget } from "../replies/delivery.js";
import { DiscordTextMarker } from "../replies/discord-text.js";
import { formatBridgePrompt, onlyMentions, quoteOf, TurnProgressTracker } from "../replies/format.js";
import type { Outbox } from "../replies/outbox.js";
import type { ScheduledRuns } from "../scheduler/scheduled-runs.js";
import type { ActiveTurn, Chat, PromptItem } from "./chat.js";
import { downloadDiscordImagesForAcp, type CopilotBridgeDiscordClient } from "./helpers.js";
import type { Workers } from "./workers.js";

export interface TurnRunnerDeps {
  readonly config: CopilotBridgeConfig;
  readonly client: CopilotBridgeDiscordClient;
  readonly daemon: AcpDaemonClient;
  readonly fetchFn: typeof fetch;
  readonly outbox: Outbox;
  readonly delivery: Delivery;
  readonly schedules: ScheduledRuns;
  readonly models: ModelController;
  readonly workers: Workers;
  jobs(): JobManager | null;
  tokenProvider?: () => string | undefined;
  isStopped(): boolean;
  log(message: string): void;
}

interface Turn extends ReplyTarget {
  readonly jobRequestId: string | null;
  /** Set when the previous process started the turn. */
  readonly resumed?: AcpTurnSummary;
}

/** A turn while it runs. */
interface LiveTurn extends ActiveTurn {
  /** The turn's ID in the Copilot manager, once it has one. */
  id: string | null;
}

/** What a request is about, for the job list and for picking it up again later. */
function summarize({ event, cleanedText, note, labels = {} }: PromptItem): string {
  const text = onlyMentions(event, cleanedText)
    ? "(They only mentioned Teto, about the quoted message.)"
    : cleanedText || event.content;
  return [note, ...Object.entries(labels).map(([name, value]) => `${name}: ${value}`), text].filter(Boolean).join("\n");
}

/** Runs one reply at a time per chat, from the prompt to the posted answer. */
export class TurnRunner {
  private introBag: string[] = [];
  private lastIntro: string | null = null;

  constructor(private readonly deps: TurnRunnerDeps) {}

  /** Sends a message to Copilot and posts the answer. */
  async run(chat: Chat, item: PromptItem, continuationRequestId?: string): Promise<void> {
    const { config, models, schedules, workers } = this.deps;
    const { event, voiceContext, scheduledContext: scheduled } = item;
    const startingItem = chat.starting;
    // Scheduled runs have their own fallback, and wake-ups would repeat the same notice every time they retry.
    if (!scheduled && !continuationRequestId) {
      if (!(await models.checkAvailable(chat, event.channel_id, event.id, "chat"))) return;
    }

    const worker = chat.worker;
    const voiceOnly = Boolean(voiceContext && !voiceContext.delegatedToMain && config.voicePostToText !== true);
    const jobs = this.deps.jobs();
    const summary = summarize(item);
    const jobRequestId =
      jobs && !voiceOnly
        ? jobs.beginTurn({
            laneKey: chat.key,
            ownerUserId: chat.person.userId,
            continuationRequestId,
            trigger: {
              messageId: event.id,
              channelId: event.channel_id,
              guildId: event.guild_id,
              authorId: event.author.id,
              authorUsername: event.author.username,
              authorGlobalName: event.author.global_name ?? null,
            },
            summary,
            quote: quoteOf(event),
            scheduled: Boolean(scheduled),
          })
        : null;
    const metadata: AcpTurnMetadata = {
      userId: chat.person.userId,
      channelId: event.channel_id,
      triggerMessageId: event.id,
      threadId: chat.threadId,
      progressMessageId: null,
      voiceOnly,
      voiceContext: voiceContext ?? null,
      scheduledContext: scheduled ?? null,
      jobRequestId,
      jobSummary: jobRequestId ? summary.slice(0, 1_500) : null,
    };

    const target: Turn = {
      chat, channelId: event.channel_id, triggerMessageId: event.id, voiceContext, voiceOnly, scheduled, jobRequestId,
    };
    await this.follow(target, async (turn) => {
      const { signal } = turn.abortController;
      const settings = models.settingsFor(chat);
      const prepared = scheduled ? await schedules.prepare(chat, scheduled, event.channel_id, signal) : {};
      if (!prepared) return null;
      if (prepared.reply !== undefined) return { text: prepared.reply, timedOut: false };
      const note = [item.note, prepared.instructions].filter(Boolean).join("\n\n");
      const prompt = continuationRequestId && jobs
        ? await jobs.buildContinuationPrompt(continuationRequestId)
        : await this.buildPrompt(target, event, item, note);
      if (!turn.interrupted) await workers.loadCurrentInstructions(chat);

      let usedTools = false;
      const attempt = async (): Promise<AcpPromptResult> => {
        signal.throwIfAborted();
        if (!scheduled) {
          await models.ensureSelected(chat, settings);
          signal.throwIfAborted();
        }
        const images = [
          ...(item.images ?? []),
          ...(await downloadDiscordImagesForAcp(event, this.deps.fetchFn, this.deps.log, signal)),
        ];
        const result = await worker.prompt(prompt, {
          preferredSessionId: chat.sessionId,
          timeoutMs: config.timeoutMs,
          signal,
          images: images.length > 0 ? images : undefined,
          onProgress: (update) => {
            if (update.kind === "tool") usedTools = true;
            turn.progress.record(update);
          },
          turnMetadata: metadata,
          onTurnStarted: (id) => {
            turn.id = id;
            chat.starting = null;
            this.shareProgressMessage(turn);
          },
        });
        chat.useSession(worker.currentSessionId);
        chat.touch();
        return result;
      };
      if (!scheduled) return attempt();
      return models.runScheduledPrompt({
        chat,
        context: scheduled,
        settings,
        attempt,
        canRetry: () => !usedTools && !turn.interrupted && !this.deps.isStopped(),
        beforeFallback: async () => {
          chat.starting = startingItem;
          if (turn.id) await this.deps.daemon.ackTurn(turn.id);
          turn.id = null;
        },
      });
    });
  }

  /** Continues a request whose background work is done. */
  async continue(chat: Chat, requestId: string): Promise<void> {
    const request = this.deps.jobs()?.getRequest(requestId);
    if (!request || request.state !== "wake_pending" || request.laneKey !== chat.key) return;
    const event: DiscordEventRecord = {
      id: request.trigger.messageId,
      guild_id: request.guildId,
      channel_id: request.channelId,
      author: {
        id: request.trigger.authorId,
        username: request.trigger.authorUsername,
        global_name: request.trigger.authorGlobalName,
        bot: false,
      },
      content: request.summary,
      timestamp: new Date().toISOString(),
      reply_to_message_id: null,
      mentions_bot: true,
      attachments: [],
      embed_count: 0,
    };
    await this.run(chat, { kind: "prompt", event, cleanedText: request.summary }, requestId);
  }

  /** Picks up a turn the previous process started. It may have ended in the meantime. */
  async resume(chat: Chat, summary: AcpTurnSummary): Promise<void> {
    const meta = summary.metadata!;
    const scheduled = meta.scheduledContext ?? undefined;
    const turn: Turn = {
      chat,
      channelId: meta.channelId,
      triggerMessageId: meta.triggerMessageId,
      voiceContext: meta.voiceContext ?? undefined,
      voiceOnly: Boolean(meta.voiceOnly),
      scheduled,
      jobRequestId: this.reclaimJobRequest(chat, meta),
      resumed: summary,
    };
    await this.follow(turn, (live) => this.awaitResumed(chat, summary, live), async () => {
      if (!scheduled?.fallbackFrom || this.deps.isStopped()) return;
      await this.deps.models.restoreScheduledModel(chat, this.deps.models.settingsFor(chat), scheduled);
    });
  }

  private async awaitResumed(chat: Chat, summary: AcpTurnSummary, live: LiveTurn): Promise<AcpPromptResult> {
    if (summary.status !== "running") {
      chat.useSession(summary.sessionId);
      if (summary.status === "cancelled") return { text: "", timedOut: false, cancelled: true };
      if (summary.status === "failed") throw new Error(summary.error ?? "Turn failed while bridge was restarting");
      return summary.result ?? { text: "", timedOut: false };
    }
    const worker = chat.worker as RemoteAcpClient;
    const result = await worker.attachTurn(summary.turnId, {
      fromIndex: 0,
      signal: live.abortController.signal,
      onProgress: (update) => live.progress.record(update),
    });
    chat.useSession(worker.currentSessionId);
    return result;
  }

  private reclaimJobRequest(chat: Chat, meta: AcpTurnMetadata): string | null {
    const jobs = this.deps.jobs();
    if (!jobs || !meta.jobRequestId) return null;
    const { userId } = chat.person;
    const known = jobs.rebindTurn(chat.key, meta.jobRequestId, {
      ownerUserId: userId,
      trigger: {
        messageId: meta.triggerMessageId,
        channelId: meta.channelId,
        guildId: chat.thread?.guild_id ?? "",
        authorId: userId,
        authorUsername: `user_${userId}`,
        authorGlobalName: null,
      },
      summary: meta.jobSummary || "(request text unavailable after a Teto restart)",
      scheduled: Boolean(meta.scheduledContext),
    });
    return known ? meta.jobRequestId : null;
  }

  /**
   * What every turn has in common: shows progress while `work` runs, then posts the answer, the error or nothing.
   * If Teto stops first, the turn is left as it is, and the next process resumes it.
   */
  private async follow(
    turn: Turn,
    work: (live: LiveTurn) => Promise<AcpPromptResult | null>,
    afterwards?: () => Promise<void>,
  ): Promise<void> {
    const { chat, channelId, triggerMessageId, scheduled, voiceOnly, jobRequestId, resumed } = turn;
    const { outbox, delivery, schedules } = this.deps;
    const jobs = this.deps.jobs();
    const live: LiveTurn = {
      id: resumed?.turnId ?? null,
      channelId,
      abortController: new AbortController(),
      progress: this.trackProgress(turn, () => live),
      interrupted: false,
      cleanupPromise: null,
      jobRequestId,
    };
    chat.activeTurn = live;

    let jobEnded = false;
    const endJob = (outcome: { interrupted?: boolean; errored?: boolean }): "final" | "suspend" => {
      if (jobEnded) return "final";
      jobEnded = true;
      return jobs?.endTurn(jobRequestId, outcome) ?? "final";
    };
    /** The manager forgets the turn. Until then, a restart would post its outcome again. */
    const acknowledge = async () => {
      const done = live.id ? this.deps.daemon.ackTurn(live.id).catch(() => {}) : undefined;
      if (resumed) await done;
    };
    const cancelled = async () => {
      endJob({ interrupted: true });
      await (live.cleanupPromise ?? outbox.dismissProgress(live));
      if (scheduled && !this.deps.isStopped()) {
        await schedules.fail(scheduled, channelId, triggerMessageId, null, "Cancelled.");
      }
      if (!this.deps.isStopped()) await acknowledge();
    };

    const showsActivity = !scheduled && (!resumed || resumed.status === "running");
    const stopTyping = showsActivity ? outbox.startTyping(channelId) : () => {};
    if (showsActivity && !voiceOnly) live.progress.start();

    let detached = false;
    try {
      const result = await work(live);
      if (!result) return;
      if (live.interrupted || result.cancelled) return await cancelled();
      const progressMessageId = await live.progress.finish();
      const finished = { ...turn, turnId: live.id, progressMessageId, timedOut: result.timedOut, text: result.text, footer: null };
      if (endJob({ errored: result.timedOut }) === "suspend") await delivery.update(finished);
      else await delivery.answer({ ...finished, footer: jobs?.finalFooter(chat.key, jobRequestId) ?? null });
      if (!this.deps.isStopped()) await acknowledge();
    } catch (err) {
      if (err instanceof AcpClientDetachedError) {
        detached = true;
        jobEnded = true;
        return;
      }
      if (live.interrupted) return await cancelled();
      endJob({ errored: true });
      const progressMessageId = await live.progress.finish();
      if (this.deps.isStopped()) return;
      await delivery.failure({ ...turn, turnId: live.id }, progressMessageId, err);
      if (!this.deps.isStopped()) await acknowledge();
    } finally {
      if (detached) live.progress.stopTimer();
      else {
        await afterwards?.();
        await live.progress.finish();
      }
      stopTyping();
      endJob({ interrupted: true });
      if (chat.activeTurn === live) chat.activeTurn = null;
      if (!detached) jobs?.refreshIndicator(chat.key);
    }
  }

  private trackProgress(turn: Turn, live: () => LiveTurn): TurnProgressTracker {
    const { config, client, outbox } = this.deps;
    const { chat, channelId, triggerMessageId, resumed } = turn;
    const intro = resumed ? undefined : this.nextIntro();
    return new TurnProgressTracker({
      client,
      channelId,
      triggerMessageId,
      intervalMs: config.progressIntervalMs,
      emoji: config.progressEmoji,
      introEmoji: config.progressIntroEmoji,
      introDurationMs: config.progressIntroDurationMs,
      introTexts: intro ? [intro] : undefined,
      existingMessageId: resumed?.metadata?.progressMessageId ?? null,
      startedAtMs: resumed?.startedAtMs,
      tokenProvider: this.deps.tokenProvider,
      footer: () => this.deps.jobs()?.progressFooter(chat.key) ?? null,
      onMessageCreated: (messageId) => {
        outbox.owed.track(messageId, { channelId, userId: chat.person.userId, replyTo: triggerMessageId });
        this.shareProgressMessage(live());
      },
      onLog: (m) => this.deps.log(`${chat.label} ${m}`),
    });
  }

  /** Tells the manager which progress message belongs to a turn, so the next process can carry on with it. */
  private shareProgressMessage(turn: LiveTurn): void {
    const progressMessageId = turn.progress.messageId;
    if (!turn.id || !progressMessageId) return;
    void this.deps.daemon.updateTurnMetadata(turn.id, { progressMessageId }).catch(() => {});
  }

  private async buildPrompt(turn: Turn, event: DiscordEventRecord, item: PromptItem, note: string): Promise<string> {
    const { chat, scheduled, jobRequestId } = turn;
    const { role, permissions } = chat.person;
    const jobs = this.deps.jobs();
    const marker = new DiscordTextMarker();
    const { sandboxMode } = permissions;
    const parts = [
      formatBridgePrompt(event, item.cleanedText, { role, sandboxMode, scheduled: Boolean(scheduled), note, labels: item.labels, marker }),
    ];
    if (jobs && !scheduled && jobs.outstandingContext(chat.key, jobRequestId, marker)) {
      // A new message is often a status question: refresh pending checks briefly first.
      await jobs.refreshLaneChecks(chat.key, 4_000);
      const outstanding = jobs.outstandingContext(chat.key, jobRequestId, marker);
      if (outstanding) parts.push(outstanding);
    }
    return parts.join("\n\n") + this.deps.schedules.reviewNote(scheduled);
  }

  /** Goes through all intro lines in random order before repeating one. */
  private nextIntro(): string | undefined {
    const lines = this.deps.config.progressIntroTexts ?? [];
    if (lines.length <= 1) return lines[0];
    if (this.introBag.length === 0) {
      const bag = [...lines];
      for (let i = bag.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [bag[i], bag[j]] = [bag[j], bag[i]];
      }
      const last = bag.length - 1;
      if (bag[last] === this.lastIntro) [bag[0], bag[last]] = [bag[last], bag[0]];
      this.introBag = bag;
    }
    this.lastIntro = this.introBag.pop()!;
    return this.lastIntro;
  }
}
