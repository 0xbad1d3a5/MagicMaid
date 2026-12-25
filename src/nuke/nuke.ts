import type { Banners } from "../bridge/banners.js";
import type { Person } from "../bridge/chat.js";
import type { Chats } from "../bridge/chats.js";
import { withThreadPinPrefix, type CopilotBridgeDiscordClient } from "../bridge/helpers.js";
import type { BridgeStore, PersistedThreadSession } from "../bridge/store.js";
import type { ThreadOpening } from "../bridge/thread-opening.js";
import type { ThreadController } from "../bridge/threads.js";
import type { CopilotBridgeConfig } from "../core/config.js";
import type { DiscordEventRecord } from "../discord/events.js";
import { DiscordApiError, MAX_MESSAGE_LENGTH } from "../discord/rest-client.js";
import type { ModelController } from "../models/model-controller.js";
import { splitDiscordMessage } from "../replies/format.js";
import type { Outbox } from "../replies/outbox.js";
import { NukeJournal } from "./journal.js";
import {
  formatFairNukeTranscript,
  ModelUnavailableError,
  NUKE_ACK_LINES,
  NUKE_KEEP_ACK_PREFIX,
  NUKE_SUMMARY_HEADER,
  NUKE_SUMMARY_MAX_AGE_MS,
  type NukeCarryOverPost,
  type NukeReport,
  type NukeSnapshotMessage,
} from "./report.js";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
/** What Discord allows for threads that should stay open: seven days. */
const PINNED_ARCHIVE_MINUTES = 10080;

export interface NukeControllerDeps {
  readonly config: CopilotBridgeConfig;
  readonly client: CopilotBridgeDiscordClient;
  readonly store: BridgeStore;
  readonly channelIds: Set<string>;
  readonly chats: Chats;
  readonly threads: ThreadController;
  readonly models: ModelController;
  readonly outbox: Outbox;
  readonly banners: Banners;
  readonly opening: ThreadOpening;
  readonly report: NukeReport;
  onChannelNuked(oldChannelId: string, newChannelId: string): void;
  onThreadRemapped(oldThreadId: string, newThreadId: string, newParentChannelId: string): void;
  redact(text: string): string;
  isDisposed(): boolean;
  log(message: string): void;
}

/** What `!nuke` was asked to do, and what it has gathered so far. */
interface NukeJob {
  readonly event: DiscordEventRecord;
  readonly person: Person;
  readonly place: "channel" | "thread";
  readonly keep: string | undefined;
  ackMessageId?: string;
  /** The placeholder that the report replaces. */
  reportMessageId?: string;
  messages: NukeSnapshotMessage[];
  /** What the report is about. Null when there won't be one. */
  transcript: string | null;
  carryOver: NukeCarryOverPost[];
}

interface KnownThread {
  readonly id: string;
  readonly name: string;
  readonly type: 11 | 12;
  readonly autoArchiveDuration?: number;
  readonly ownerUserId: string | null;
  /** What Teto saved about it. Stays usable, and current, after the thread is gone. */
  readonly entry: PersistedThreadSession | undefined;
  /** Pinned by hand or by a schedule, so it always survives. */
  readonly pinned: boolean;
}

/** `!nuke`: replaces a channel or thread with an empty copy, keeping what matters. */
export class NukeController {
  private readonly journal: NukeJournal;
  private readonly nuking = new Set<string>();
  private readonly carryingOverParents = new Set<string>();

  constructor(private readonly deps: NukeControllerDeps) {
    this.journal = new NukeJournal({
      enabled: deps.config.enabled,
      client: deps.client,
      store: deps.store,
      channelIds: deps.channelIds,
      isNuking: (id) => this.nuking.has(id),
      onChannelNuked: deps.onChannelNuked,
      isDisposed: deps.isDisposed,
      log: deps.log,
    });
  }

  /** True while `!nuke` replaces this channel or thread (its data is about to be remapped). */
  isNuking(channelId: string): boolean {
    return this.nuking.has(channelId);
  }

  isCarryingOverParent(parentId: string): boolean {
    return this.carryingOverParents.has(parentId);
  }

  /** Finishes or undoes what a crash interrupted. */
  recover(): Promise<number> {
    return this.journal.recover();
  }

  async run(
    event: DiscordEventRecord,
    person: Person,
    botUserId: string | null | undefined,
    keep: string | undefined,
    thread: PersistedThreadSession | null,
  ): Promise<void> {
    const problem = thread ? this.threadProblem(event, thread) : this.channelProblem(event, person);
    if (problem) {
      await this.deps.outbox.send(event.channel_id, problem, event.id);
      return;
    }

    const { chats, models, config } = this.deps;
    const main = chats.main(person.userId);
    if (thread) {
      const chat = chats.openThread(thread.thread_id);
      chat?.interrupt();
      chat?.dropPrompts();
    } else if (main.activeTurn?.channelId === event.channel_id) {
      main.interrupt();
    }
    const needsModel = !thread || config.nukeSummaryEnabled || keep;
    if (needsModel && !(await models.checkAvailable(main, event.channel_id, event.id, "nuke"))) return;

    const place = thread ? "thread" : "channel";
    const job: NukeJob = { event, person, place, keep, messages: [], transcript: null, carryOver: [] };
    this.nuking.add(event.channel_id);
    try {
      await this.acknowledge(job);
      if (thread) await this.nukeThread(job, thread);
      else await this.nukeChannel(job, botUserId);
    } catch (err) {
      if (job.reportMessageId) this.deps.outbox.owed.forget(job.reportMessageId);
      await this.reportFailure(job, err);
    } finally {
      this.nuking.delete(event.channel_id);
    }
  }

  // ---- Whether it can run

  private channelProblem(event: DiscordEventRecord, person: Person): string | null {
    const { client, chats, threads } = this.deps;
    if (!client.nukeChannel) return "⚠️ Channel nuking is not supported by this Discord client.";
    if (this.nuking.has(event.channel_id)) return "A `!nuke` is already running in this channel.";
    const nukingThread = [...this.nuking].find((id) => threads.isChildThreadOf(id, event.channel_id));
    if (nukingThread) {
      return `⚠️ A \`!nuke\` is currently running in thread <#${nukingThread}> — wait for it to finish before nuking this channel.`;
    }
    if (chats.all().some((chat) => chat.person.userId !== person.userId && chat.activeTurn?.channelId === event.channel_id)) {
      return "⚠️ Another user's turn is currently running in this channel — wait for it to finish before running `!nuke`.";
    }
    for (const chat of chats.threads()) {
      if (!threads.isChildThreadOf(chat.threadId!, event.channel_id)) continue;
      const running = chat.busy || chat.activeTurn;
      if (!running && !chat.has((item) => item.kind === "prompt" || item.kind === "reset")) continue;
      const state = running ? "An active Copilot turn is currently running" : "A message is queued";
      return `⚠️ ${state} in thread <#${chat.threadId}> (<@${chat.person.userId}>) — wait for it to finish before running \`!nuke\` in this channel.`;
    }
    return this.unpostedProblem((id) => id === event.channel_id || threads.isChildThreadOf(id, event.channel_id));
  }

  /** An answer that waits for Discord would lose its channel. */
  private unpostedProblem(matches: (channelId: string) => boolean): string | null {
    const channelId = this.deps.outbox.owed.unpostedIn(matches);
    return channelId ? `⚠️ An answer is still being posted in <#${channelId}> — wait for it before running \`!nuke\`.` : null;
  }

  private threadProblem(event: DiscordEventRecord, thread: PersistedThreadSession): string | null {
    const { client } = this.deps;
    if (!client.createThread || !client.deleteChannel) return "⚠️ Thread nuking is not supported by this Discord client.";
    if (this.nuking.has(event.channel_id)) return "A `!nuke` is already running in this thread.";
    if (this.nuking.has(thread.parent_channel_id)) {
      return `⚠️ The parent channel (<#${thread.parent_channel_id}>) is currently being nuked — wait for it to finish before running \`!nuke\` here.`;
    }
    return this.unpostedProblem((id) => id === event.channel_id);
  }

  // ---- The channel version

  private async nukeChannel(job: NukeJob, botUserId: string | null | undefined): Promise<void> {
    const { client, chats, threads, banners, channelIds, outbox } = this.deps;
    const { event, person } = job;
    const { active, archived } = await this.findThreads(event.channel_id, event.guild_id);
    await this.readMessages(job, (transcript) => this.addArchivedThreads(transcript, archived));
    if (!(await this.pickCarryOver(job))) return;

    let filled = false;
    const fill = async (channelId: string) => {
      filled = true;
      await banners.post(channelId, { mode: "upload" });
      // Reserved right away, so nobody can write above the report while it's being written.
      await this.reserveReport(job, channelId);
      await this.postCarryOver(job, channelId);
    };
    const startedAt = new Date().toISOString();
    type Swap = { guild_id: string; old_channel_id: string; new_channel_id?: string; name: string; parent_id?: string | null };
    const record = (phase: "creating" | "staging" | "revealed", swap: Swap) =>
      this.journal.record({
        guild_id: swap.guild_id,
        old_channel_id: swap.old_channel_id,
        new_channel_id: swap.new_channel_id ?? null,
        name: swap.name,
        parent_id: swap.parent_id ?? null,
        phase,
        started_at: startedAt,
      });
    const result = await client.nukeChannel!(event.channel_id, {
      stageHiddenForBotId: botUserId || undefined,
      onBeforeCreate: (source) => record("creating", source),
      beforeDelete: async (created) => {
        record("staging", created);
        await fill(created.new_channel_id);
      },
      onAfterReveal: (created) => record("revealed", created),
      onRollbackComplete: () => this.journal.clear(event.channel_id),
    });
    this.journal.clear(event.channel_id);
    if (!filled) await fill(result.new_channel_id);

    const { old_channel_id: oldId, new_channel_id: newId } = result;
    if (oldId !== newId) {
      banners.forget(oldId);
      this.deps.opening.forgetWebhook(oldId);
    }
    if (channelIds.delete(oldId)) channelIds.add(newId);
    this.deps.onChannelNuked(oldId, newId);

    const goneIds = new Set(active.map((t) => t.id));
    for (const entry of threads.getThreadSessions()) if (entry.parent_channel_id === oldId) goneIds.add(entry.thread_id);
    for (const id of goneIds) {
      chats.openThread(id)?.close("parent channel nuked");
      threads.sessions.delete(id);
    }
    const carried = await this.carryOverThreads(active, result.guild_id, newId);
    if (goneIds.size > 0) threads.persistSessions();
    outbox.owed.forgetIn((id) => id === oldId || goneIds.has(id));

    this.deps.log(
      `[user:${person.userId}] Nuked channel #${result.name} (${oldId} -> ${newId}, overwrites=${result.overwrites_copied}, activeThreadsCarried=${carried}, archivedThreadsSummarized=${archived.length})`,
    );
    const count = (n: number, what: string) => (n > 0 ? [`${n} ${what.replace("thread", n === 1 ? "thread" : "threads")}`] : []);
    const notes = [
      ...count(carried, "active thread carried over"),
      ...count(archived.length, "archived thread summarized in Maid's Report"),
    ];
    await this.postNotice(
      newId,
      `💥 Channel nuked — all ${result.overwrites_copied} permission overwrite(s) & Copilot user sessions preserved${
        notes.length > 0 ? ` (${notes.join("; ")})` : ""
      }. *(Use \`!reset\` to reset your Copilot session.)*`,
    );
    await this.writeReport(job, newId);
  }

  /** Open and pinned threads move to the new channel. Archived ones only appear in the report. */
  private async findThreads(channelId: string, guildId: string): Promise<{ active: KnownThread[]; archived: KnownThread[] }> {
    const { client, threads } = this.deps;
    const active = new Map<string, KnownThread>();
    const archived = new Map<string, KnownThread>();
    const describe = (
      id: string,
      t: { name?: string | null; type: number; owner_id?: string | null; auto_archive_duration?: number | null },
    ): KnownThread => {
      const entry = threads.sessions.get(id);
      const pinned = entry ? threads.isEffectivelyPinned(entry) : threads.hasActiveSchedule(id);
      return {
        id,
        name: t.name || entry?.name || "(unnamed thread)",
        type: t.type === 12 ? 12 : 11,
        autoArchiveDuration: pinned ? PINNED_ARCHIVE_MINUTES : (t.auto_archive_duration ?? entry?.auto_archive_duration),
        ownerUserId: entry?.owner_user_id ?? t.owner_id ?? null,
        entry,
        pinned,
      };
    };

    if (client.listActiveThreads && guildId) {
      try {
        for (const t of await client.listActiveThreads(guildId)) {
          if (t.parent_id !== channelId) continue;
          const thread = describe(t.id, t);
          (t.archived && !thread.pinned ? archived : active).set(t.id, thread);
        }
      } catch (err) {
        this.deps.log(`Failed to list active threads before !nuke: ${errorText(err)}`);
      }
    }
    if (client.listArchivedThreads) {
      try {
        for (const t of await client.listArchivedThreads(channelId)) {
          if (active.has(t.id)) continue;
          const thread = describe(t.id, t);
          (thread.pinned ? active : archived).set(t.id, thread);
        }
      } catch (err) {
        this.deps.log(`Failed to list archived threads before !nuke: ${errorText(err)}`);
      }
    }
    // Threads Teto knows that Discord didn't return.
    for (const entry of threads.getThreadSessions()) {
      const id = entry.thread_id;
      if (entry.parent_channel_id !== channelId || active.has(id) || archived.has(id)) continue;
      const thread = describe(id, entry);
      if (entry.archived && !thread.pinned) archived.set(id, thread);
      else if (!client.listActiveThreads || (thread.pinned && !client.listArchivedThreads)) active.set(id, thread);
    }
    return { active: [...active.values()], archived: [...archived.values()] };
  }

  private async addArchivedThreads(transcript: string, archived: readonly KnownThread[]): Promise<string> {
    const { report, banners } = this.deps;
    const { filenames, text } = banners.assets();
    const blocks: string[] = [];
    for (const thread of archived.slice(0, 20)) {
      try {
        const messages = await report.readHistory(thread.id, {
          excludeMessageIds: new Set(),
          bannerFilenames: filenames,
          bannerText: text,
          maxMessages: 200,
          maxAgeMs: 0,
        });
        const sessionId = thread.entry?.session_id;
        const session = sessionId ? ` session:${sessionId.slice(0, 8)}` : "";
        blocks.push(
          `[Archived Thread: "${thread.name}" (owner:${thread.ownerUserId ?? "unknown"}${session})]\n${
            formatFairNukeTranscript(messages).trim() || "(no messages captured)"
          }`,
        );
      } catch (err) {
        this.deps.log(`Failed to read archived thread ${thread.id} before !nuke: ${errorText(err)}`);
      }
    }
    if (blocks.length === 0) return transcript;
    const section = `<archived_threads>\n${blocks.join("\n\n")}\n</archived_threads>`;
    return transcript.trim() ? `${transcript}\n\n${section}` : section;
  }

  /** Recreates threads in the new channel, with their Copilot sessions and settings. Returns how many. */
  private async carryOverThreads(
    active: readonly KnownThread[],
    guildId: string,
    parentId: string,
  ): Promise<number> {
    const { client, threads, banners } = this.deps;
    if (active.length === 0 || !client.createThread) return 0;
    let carried = 0;
    this.carryingOverParents.add(parentId);
    try {
      for (const thread of active) {
        try {
          const sessionId = thread.entry?.session_id ?? null;
          const name = thread.pinned ? withThreadPinPrefix(thread.name) : thread.name;
          const created = await client.createThread(parentId, {
            name,
            type: thread.type,
            autoArchiveDuration: thread.autoArchiveDuration ?? 1440,
          });
          if (thread.ownerUserId) {
            const now = new Date().toISOString();
            threads.sessions.set(created.id, {
              created_at: now,
              last_used_at: now,
              ...thread.entry,
              thread_id: created.id,
              guild_id: guildId,
              parent_channel_id: parentId,
              owner_user_id: thread.ownerUserId,
              session_id: sessionId,
              name: created.name || name,
              type: thread.type,
              ...(thread.autoArchiveDuration ? { auto_archive_duration: thread.autoArchiveDuration } : {}),
              archived: false,
            });
            await this.addOwner(created.id, thread.ownerUserId);
          }
          this.deps.onThreadRemapped(thread.id, created.id, parentId);
          carried += 1;
          await banners.post(created.id, { mode: "thread-forward", parentChannelId: parentId });
          const state = sessionId ? `session \`${sessionId.slice(0, 8)}\` preserved` : "ready to continue";
          await client
            .sendMessage(created.id, `-# ✦ Thread carried over after \`!nuke\` · ${state}`, { silent: true })
            .catch(() => {});
        } catch (err) {
          this.deps.log(`Failed to carry over active thread "${thread.name}" (${thread.id}): ${errorText(err)}`);
        }
      }
    } finally {
      this.carryingOverParents.delete(parentId);
    }
    return carried;
  }

  // ---- The thread version

  private async nukeThread(job: NukeJob, old: PersistedThreadSession): Promise<void> {
    const { client, chats, threads, banners, outbox } = this.deps;
    const parentId = old.parent_channel_id;
    await this.readMessages(job);
    if (!(await this.pickCarryOver(job))) return;

    const pinned = threads.isEffectivelyPinned(old);
    const name = pinned ? withThreadPinPrefix(old.name) : old.name;
    const type = old.type === 12 ? 12 : 11;
    const autoArchiveDuration = pinned ? PINNED_ARCHIVE_MINUTES : (old.auto_archive_duration ?? 1440);
    this.carryingOverParents.add(parentId);
    const created = await client
      .createThread!(parentId, { name, type, autoArchiveDuration })
      .finally(() => this.carryingOverParents.delete(parentId));

    let entry: PersistedThreadSession;
    try {
      await this.addOwner(created.id, old.owner_user_id);
      await banners.post(created.id, { mode: "thread-forward", parentChannelId: parentId });
      await this.reserveReport(job, created.id);
      await this.postCarryOver(job, created.id);

      // Only now, so nothing that changed in the thread meanwhile is lost.
      entry = {
        ...old,
        thread_id: created.id,
        name: created.name || name,
        type,
        auto_archive_duration: autoArchiveDuration,
        archived: false,
        last_used_at: new Date().toISOString(),
      };
      threads.sessions.delete(old.thread_id);
      threads.sessions.set(created.id, entry);
      threads.persistSessions();
      await client.deleteChannel!(old.thread_id);
    } catch (err) {
      // The old thread is still there, so it stays the one in use.
      threads.sessions.delete(created.id);
      threads.sessions.set(old.thread_id, old);
      threads.persistSessions();
      await client.deleteChannel!(created.id).catch(() => {});
      throw err;
    }
    this.deps.onThreadRemapped(old.thread_id, created.id, parentId);
    chats.openThread(old.thread_id)?.close("thread nuked");
    outbox.owed.forgetIn((id) => id === old.thread_id);

    this.deps.log(
      `[user:${job.person.userId}] Nuked thread "${entry.name}" (${old.thread_id} -> ${created.id}, session=${entry.session_id ?? "pending"})`,
    );
    const session = entry.session_id ? ` (\`${entry.session_id.slice(0, 8)}\`)` : "";
    await this.postNotice(
      created.id,
      `💥 Thread cleared — Copilot session preserved${session}${entry.pinned ? " · pinned" : ""}. *(Use \`!reset\` to reset this thread's session.)*`,
    );
    await this.writeReport(job, created.id);
  }

  // ---- Steps both versions share

  private async acknowledge(job: NukeJob): Promise<void> {
    const preparing = job.place === "channel" ? "a spotless new parlor" : "a fresh thread";
    const line = job.keep
      ? `${NUKE_KEEP_ACK_PREFIX} Packing up what you asked to keep and preparing ${preparing}… ✨`
      : NUKE_ACK_LINES[Math.floor(Math.random() * NUKE_ACK_LINES.length)];
    try {
      const sent = await this.deps.client.sendMessage(job.event.channel_id, line, {
        replyToMessageId: job.event.id,
        repliedUser: false,
        silent: true,
      });
      job.ackMessageId = sent.id;
    } catch (err) {
      this.deps.log(`Failed to post !nuke ack message: ${errorText(err)}`);
    }
  }

  private async removeAcknowledgement(job: NukeJob): Promise<void> {
    if (job.ackMessageId) await this.deps.client.deleteMessage?.(job.event.channel_id, job.ackMessageId).catch(() => {});
    job.ackMessageId = undefined;
  }

  /** Reads what's there before anything is deleted. */
  private async readMessages(job: NukeJob, complete?: (transcript: string) => Promise<string>): Promise<void> {
    const { config, client, banners, report } = this.deps;
    if (!(config.nukeSummaryEnabled || job.keep) || !client.getMessages) return;
    const sentAt = Date.parse(job.event.timestamp);
    const { filenames, text } = banners.assets();
    try {
      job.messages = await report.readHistory(job.event.channel_id, {
        excludeMessageIds: new Set([job.event.id, ...(job.ackMessageId ? [job.ackMessageId] : [])]),
        bannerFilenames: filenames,
        bannerText: text,
        maxMessages: config.nukeSummaryMaxMessages ?? 1000,
        maxAgeMs: NUKE_SUMMARY_MAX_AGE_MS,
        anchorTimestampMs: Number.isFinite(sentAt) ? sentAt : Date.now(),
      });
      if (!config.nukeSummaryEnabled) return;
      const transcript = formatFairNukeTranscript(job.messages);
      job.transcript = complete ? await complete(transcript) : transcript;
    } catch (err) {
      this.deps.log(`Failed to read ${job.place} messages before !nuke: ${errorText(err)}`);
    }
  }

  /** Downloads what should be kept. Returns false if the model for that is gone. Nothing may be deleted if this fails. */
  private async pickCarryOver(job: NukeJob): Promise<boolean> {
    if (!job.keep) return true;
    if (job.messages.length === 0) throw new Error("I couldn't read any messages here to keep, so nothing was deleted.");
    const { event, person } = job;
    try {
      job.carryOver = await this.deps.report.selectCarryOver(person.userId, job.messages, job.keep, event.reply_to_message_id);
    } catch (err) {
      if (err instanceof ModelUnavailableError) {
        await this.removeAcknowledgement(job);
        const chat = this.deps.chats.main(person.userId);
        const model = person.settings.model ?? err.modelName;
        await this.deps.models.reportModelUnavailable(chat, event.channel_id, event.id, model, err.message, null, "nuke");
        return false;
      }
      throw err;
    }
    if (job.carryOver.length === 0) throw new Error("I couldn't find what you asked to keep, so nothing was deleted.");
    return true;
  }

  /** Posts a placeholder for the report, or the whole report if nothing happened. */
  private async reserveReport(job: NukeJob, channelId: string): Promise<void> {
    if (job.transcript === null) return;
    const isQuiet = !job.transcript.trim();
    try {
      const sent = await this.deps.client.sendMessage(
        channelId,
        isQuiet
          ? await this.deps.report.write(job.person.userId, "")
          : `${NUKE_SUMMARY_HEADER}\n*Preparing my report for Goshujin-sama…* 🪶`,
        { silent: true },
      );
      if (isQuiet) return;
      job.reportMessageId = sent.id;
      this.deps.outbox.owed.track(sent.id, { channelId, userId: job.person.userId, edit: true });
    } catch (err) {
      this.deps.log(`Failed to post !nuke summary placeholder: ${errorText(err)}`);
    }
  }

  private async writeReport(job: NukeJob, channelId: string): Promise<void> {
    const { reportMessageId: temporaryMessageId, transcript } = job;
    if (!temporaryMessageId || !transcript) return;
    const text = await this.deps.report.write(job.person.userId, transcript);
    await this.deps.outbox.owed.post({ id: `report:${temporaryMessageId}`, channelId, temporaryMessageId, text }).tried;
  }

  /** Before anything is deleted, so it throws if something can't be kept. */
  private async postCarryOver(job: NukeJob, channelId: string): Promise<void> {
    for (const { content, files } of job.carryOver) {
      try {
        const chunks = content ? splitDiscordMessage(content, MAX_MESSAGE_LENGTH) : [""];
        for (const [i, chunk] of chunks.entries()) {
          await this.deps.client.sendMessage(channelId, chunk, { silent: true, files: i === 0 && files?.length ? files : undefined });
        }
      } catch (err) {
        throw new Error(`I couldn't post what you asked to keep, so nothing was deleted. ${errorText(err)}`);
      }
    }
  }

  private async addOwner(threadId: string, ownerId: string): Promise<void> {
    await this.deps.client.addThreadMember?.(threadId, ownerId).catch((err) => {
      this.deps.log(`Failed to add owner ${ownerId} to thread ${threadId}: ${errorText(err)}`);
    });
  }

  private async postNotice(channelId: string, text: string): Promise<void> {
    try {
      const notice = await this.deps.client.sendMessage(channelId, text, { silent: true });
      this.deps.outbox.deleteSoon(channelId, notice.id);
    } catch (err) {
      this.deps.log(`Failed to post !nuke completion notice: ${errorText(err)}`);
    }
  }

  private async reportFailure(job: NukeJob, err: unknown): Promise<void> {
    const { event, person, place } = job;
    await this.removeAcknowledgement(job);
    const status = err instanceof DiscordApiError ? err.status : (err as { status?: unknown } | null)?.status;
    if (status === 403) {
      const fix =
        place === "channel"
          ? "Grant **Manage Channels** and **Manage Roles** to this bot in **Server Settings → Roles → Teto**"
          : "Grant **Manage Threads** and **Create Public/Private Threads** to this bot";
      await this.deps.outbox.send(
        event.channel_id,
        `⚠️ Missing permissions to nuke this ${place} (nothing was deleted). ${fix}, then try \`!nuke\` again.`,
        event.id,
      );
      return;
    }
    const reason = this.deps.redact(errorText(err)).slice(0, 300);
    this.deps.log(`[user:${person.userId}] !nuke of a ${place} failed: ${reason}`);
    await this.deps.outbox.send(event.channel_id, `⚠️ Failed to nuke ${place}: ${reason}`, event.id);
  }
}
