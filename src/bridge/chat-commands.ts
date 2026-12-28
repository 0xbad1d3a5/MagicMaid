import { AccessDeniedError, execute, ItemNotFoundError } from "../access/policy.js";
import {
  CommandRegistry,
  createCommands,
  type CommandCall,
  type CommandHost,
  type CommandMatch,
} from "../commands/commands.js";
import type { CopilotBridgeConfig } from "../core/config.js";
import type { DiscordEventRecord } from "../discord/events.js";
import { MAX_MESSAGE_LENGTH } from "../discord/rest-client.js";
import type { JobManager } from "../jobs/job-manager.js";
import { laneKeyForMain, laneKeyForThread } from "../jobs/job-types.js";
import type { ModelController } from "../models/model-controller.js";
import { splitDiscordMessage } from "../replies/format.js";
import type { Outbox } from "../replies/outbox.js";
import type { RenderedTableFile } from "../replies/tables.js";
import { describeAutomation } from "../scheduler/automation.js";
import { formatSchedulesListForDiscord, type Scheduler } from "../scheduler/scheduler.js";
import type { TetoLifecycle } from "../service/lifecycle.js";
import type { VoiceCoordinator } from "../voice/voice-coordinator.js";
import type { Chat, Person, QueueItem } from "./chat.js";
import { actorOf, type Chats } from "./chats.js";
import type { InstructionsController } from "./instructions.js";
import type { NukeController } from "../nuke/nuke.js";
import { stoppedWaitingNote, type CopilotBridgeDiscordClient } from "./helpers.js";
import { adminNote, postRequest } from "./relay.js";
import type { Rewinder } from "./rewind.js";
import type { SandboxThreads } from "./sandbox-threads.js";
import type { SideQuestions } from "./side-questions.js";
import type { PersistedThreadSession } from "./store.js";
import { threadTitle, type ThreadController } from "./threads.js";

export interface ChatCommandsDeps {
  readonly config: CopilotBridgeConfig;
  readonly client: CopilotBridgeDiscordClient;
  readonly chats: Chats;
  readonly threads: ThreadController;
  readonly models: ModelController;
  readonly instructions: InstructionsController | null;
  readonly questions: SideQuestions;
  readonly rewinder: Rewinder;
  readonly sandboxes: SandboxThreads;
  readonly voice: VoiceCoordinator;
  readonly nuke: NukeController;
  readonly outbox: Outbox;
  jobs(): JobManager | null;
  scheduler(): Scheduler | null;
  lifecycle(): TetoLifecycle | null;
  mustWait(item: QueueItem): boolean;
  redact(text: string): string;
  log(message: string): void;
}

/** What `!commands` and ordinary messages do to a chat. */
export class ChatCommands {
  private readonly registry: CommandRegistry;

  constructor(private readonly deps: ChatCommandsDeps) {
    this.registry = new CommandRegistry(createCommands(this.createHost()));
  }

  match(text: string, inThread: boolean, inVoiceChat = false): CommandMatch | null {
    return this.registry.match(text, inThread, inVoiceChat);
  }

  run(
    match: CommandMatch,
    event: DiscordEventRecord,
    person: Person,
    threadEntry: PersistedThreadSession | null,
    botUserId?: string | null,
  ): void {
    const call: CommandCall = {
      botUserId,
      actor: actorOf(person),
      event,
      person,
      threadEntry,
      args: match.args,
      targetUserId: match.targetUserId ?? person.userId,
      targeted: match.targetUserId !== null,
    };
    const fail = (err: unknown) => {
      const known = err instanceof AccessDeniedError || err instanceof ItemNotFoundError;
      const detail = this.deps.redact(err instanceof Error ? err.message : String(err));
      this.deps.log(`[user:${person.userId}] !${match.command.names[0]} ${known ? "refused" : "failed"}: ${detail}`);
      void this.deps.outbox.send(event.channel_id, known ? detail : `⚠️ ${detail.slice(0, 1_500)}`, event.id);
    };
    if (!match.route) {
      void this.deps.outbox.send(event.channel_id, match.usage ?? "", event.id);
      return;
    }
    try {
      const route = match.route;
      const result = execute(call.actor, { ...route, run: (c: CommandCall) => {
        if (c.targeted && !this.deps.chats.people.has(c.targetUserId)) throw new Error("That user isn't set up in Teto.");
        return route.run(c);
      } }, call);
      if (result) void result.catch(fail);
    } catch (err) {
      fail(err);
    }
  }

  /** Command results that name other people don't ping them. */
  private async reply(call: CommandCall, text: string, files?: RenderedTableFile[]): Promise<void> {
    const chunks = splitDiscordMessage(text, MAX_MESSAGE_LENGTH);
    for (const [i, chunk] of chunks.entries()) {
      await this.deps.outbox.send(call.event.channel_id, chunk, call.event.id, i === chunks.length - 1 ? files : undefined, false);
    }
  }

  private createHost(): CommandHost {
    const { outbox, chats, threads } = this.deps;
    /** The thread a command is about. Naming someone inside their own thread means that thread. */
    const threadOf = (call: CommandCall): PersistedThreadSession | null => {
      if (!call.targeted) return call.threadEntry;
      const here = threads.sessions.get(call.event.channel_id);
      return here?.owner_user_id === call.targetUserId ? here : null;
    };
    const openChat = (call: CommandCall) => chats.ifOpen(call.targetUserId, threadOf(call));
    const laneKeyFor = (call: CommandCall) => {
      const thread = threadOf(call);
      return thread ? laneKeyForThread(thread.thread_id) : laneKeyForMain(call.targetUserId);
    };
    /** Naming someone outside their threads can be about all their chats. */
    const isAboutAllChats = (call: CommandCall) => call.targeted && !threadOf(call);
    const firstWord = (call: CommandCall) => call.args.split(/\s+/)[0];
    const requireScheduler = () => {
      const scheduler = this.deps.scheduler();
      if (!scheduler) throw new Error("Scheduler is not enabled on this MagicMaid instance.");
      return scheduler;
    };
    const requireJobs = () => {
      const jobs = this.deps.jobs();
      if (!jobs) throw new Error("Background jobs are disabled on this MagicMaid instance.");
      return jobs;
    };
    const jobFor = (call: CommandCall) => {
      const job = requireJobs().getJob(firstWord(call));
      if (!job) throw new ItemNotFoundError("background job");
      return job;
    };

    return {
      threadOwner: (id) => threads.sessions.get(id)?.owner_user_id ?? null,
      jobOwner: (id) => this.deps.jobs()?.getJob(id)?.ownerUserId ?? null,
      scheduleOwner: (id) => this.deps.scheduler()?.getTask(id)?.owner_user_id ?? null,
      cameraOwner: (guildId) => this.deps.voice.cameraOwner(guildId),

      help: (call) => void outbox.send(call.event.channel_id, this.registry.help(call.actor), call.event.id),

      model: (call) => {
        const { person } = chats.main(call.targetUserId);
        const thread = threadOf(call);
        const label = call.targeted ? `👤 <@${person.userId}>'s ${thread ? "thread" : "main chat"}\n` : "";
        this.deps.models.handleModelCommand(
          call.event,
          { person, thread },
          call.args,
          (text) => void this.reply(call, `${label}${text}`),
        );
      },

      instructions: async (call, action) => {
        const { instructions } = this.deps;
        if (!instructions) throw new Error("Custom instructions aren't available on this MagicMaid instance.");
        await instructions.handle(call, action, (text, files) => this.reply(call, text, files));
      },

      stop: (call) =>
        isAboutAllChats(call) ? this.stopEverythingFor(call) : this.stopChat(call, openChat(call), threadOf(call), laneKeyFor(call)),

      reset: (call) => {
        const { event, person, threadEntry } = call;
        const stillRunning = this.deps.jobs()?.cancelLane(laneKeyFor(call), "The conversation was reset with !reset.") ?? [];
        if (stillRunning.length > 0) {
          void outbox.send(event.channel_id, stoppedWaitingNote(stillRunning), event.id);
        }
        const chat = chats.for(person.userId, threadEntry);
        chat.interrupt();
        chat.dropPrompts();
        chat.send({ kind: "reset", event });
      },

      rewind: ({ event, person, threadEntry }) => {
        const chat = chats.for(person.userId, threadEntry);
        // It says why when it can't go back, once it's this command's turn.
        void this.deps.rewinder.interruptIfPossible(chat, event).catch(() => {});
        chat.send({ kind: "rewind", event });
      },

      openThread: async ({ event, person, threadEntry, args }) => {
        const entry = await threads.create({
          guildId: event.guild_id,
          parentId: threadEntry?.parent_channel_id ?? event.channel_id,
          ownerId: person.userId,
          name: threadTitle(args) || "New thread",
          autoArchiveDuration: 4320,
        });
        threads.opened(entry);
        await outbox.send(event.channel_id, `🧵 <#${entry.thread_id}>`, event.id);
      },
      deleteThread: async (call) => {
        const { client, nuke } = this.deps;
        const here = call.event.channel_id;
        const entry = threads.sessions.get(call.args || here);
        if (!entry) throw new ItemNotFoundError("thread");
        const { thread_id: id, name } = entry;
        if (entry.pinned) return this.reply(call, `📌 I kept <#${id}> because it's pinned. Use \`!unpin\` in it first.`);
        if (threads.hasActiveSchedule(id)) {
          return this.reply(call, `⏰ I kept <#${id}> because it has scheduled tasks. Delete them first: \`!schedule list here\` in it shows them.`);
        }
        if (nuke.isNuking(id) || nuke.isNuking(entry.parent_channel_id)) throw new Error("A `!nuke` is running there. Try again when it's done.");
        if (!client.deleteChannel) throw new Error("This Discord client can't delete threads.");
        // Discord's delete event stops its chat and forgets it, like when it's deleted by hand.
        await client.deleteChannel(id);
        this.deps.log(`[user:${call.person.userId}] Deleted thread ${id}`);
        if (id !== here) await this.reply(call, `🗑️ Deleted **${name}**.`);
      },
      openSandbox: (call) => this.deps.sandboxes.open(call.event, call.person, call.threadEntry, call.args),
      resetSandbox: (call) => chats.main(call.person.userId).send({ kind: "reset_sandbox", event: call.event }),

      ask: (call) => this.deps.questions.ask(call.event, { person: call.person, thread: call.threadEntry }, call.args),

      say: (call) => this.sayInChat(call, threadOf(call)),

      queueMessage: (call) => {
        if (!call.args && call.event.attachments.length === 0) {
          void outbox.send(
            call.event.channel_id,
            "Usage: `!queue <message>` to queue without interrupting, `!queue list` to view pending messages, or `!queue clear` to remove them.",
            call.event.id,
          );
          return;
        }
        this.sendMessage(call.event, call.person, call.threadEntry, call.args, true);
      },
      manageQueue: (call, clear) => this.manageQueue(call, isAboutAllChats(call) ? chats.of(call.targetUserId) : [openChat(call)], clear),

      listJobs: (call, scope) =>
        this.reply(
          call,
          requireJobs().describeJobs({
            currentLaneKey: laneKeyFor(call),
            ownerUserId: scope === "all" ? null : call.targetUserId,
            onlyHere: scope === "here",
          }),
        ),
      jobLog: async (call) => this.reply(call, await requireJobs().describeLog(jobFor(call))),
      releaseJob: async (call) => {
        const job = jobFor(call);
        requireJobs().releaseJob(job);
        await this.reply(
          call,
          job.kind === "process" && job.state === "running"
            ? `Released \`${job.id}\`. Teto stopped waiting for it; the process keeps running.`
            : `Released \`${job.id}\`.`,
        );
      },
      stopJob: async (call) => {
        const job = jobFor(call);
        const outcome = await requireJobs().stopJob(job, "Stopped with !jobs stop.");
        await this.reply(call, `\`${job.id}\`: ${outcome}.`);
      },

      createSchedule: (call) => {
        requireScheduler();
        const { event } = call;
        if (!call.args) {
          void outbox.send(
            event.channel_id,
            "Usage: `!schedule create <request>` (e.g. `!schedule create ping me in 1 minute`).",
            event.id,
          );
          return;
        }
        this.sendMessage(
          event,
          call.person,
          call.threadEntry,
          call.args,
          false,
          `Explicit !schedule create request — create the requested scheduled task for channel ${event.channel_id}` +
            `${event.guild_id ? ` (guild ${event.guild_id})` : ""}${call.targeted ? ` owned by owner_user_id ${call.targetUserId}` : ""} using the schedule_create tool` +
            ` (use action_kind="message" for simple reminders/pings, or action_kind="prompt" for tasks requiring Copilot to check/run something),` +
            ` then confirm concisely with the schedule ID and next run time.`,
        );
      },
      listSchedules: async (call, scope) => {
        const tasks = requireScheduler().listTasks(call.actor, {
          owner_user_id: scope === "all" ? undefined : call.targetUserId,
          channel_id: scope === "here" ? call.event.channel_id : undefined,
        });
        const heading =
          scope === "all"
            ? "**⏰ All Active Schedules**"
            : call.targeted
              ? `**⏰ <@${call.targetUserId}>'s Active Schedules**`
              : scope === "here"
                ? `**⏰ Active Schedules in <#${call.event.channel_id}>**`
                : "**⏰ Your Active Schedules**";
        await this.reply(call, formatSchedulesListForDiscord(tasks, { heading, includeOwner: scope === "all" }));
      },
      inspectSchedule: async (call) => {
        const task = requireScheduler().getTask(firstWord(call));
        if (!task || (task.channel_id !== call.event.channel_id && task.thread_id !== call.event.channel_id)) {
          throw new Error("Use `!schedule inspect <id>` in the schedule's channel or thread.");
        }
        await this.reply(
          call,
          task.action_kind === "prompt" && task.schedule_kind !== "once"
            ? describeAutomation(task)
            : "This task does not use recurring prompt optimization.",
        );
      },
      runSchedule: async (call, optimize) => {
        const task = await requireScheduler().runTaskNow(firstWord(call), call.actor, optimize);
        await this.reply(call, `▶️ Triggered schedule **${task.name}** (\`${task.id}\`).`);
      },
      deleteSchedule: async (call) => {
        const removed = requireScheduler().deleteTask(firstWord(call), call.actor);
        await this.reply(call, `🗑️ Deleted schedule **${removed.name}** (\`${removed.id}\`).`);
      },

      pin: (call, pin) => threads.handlePinThreadCommand(call.event, call.threadEntry, pin),
      restart: async (call, mode) => {
        const lifecycle = this.deps.lifecycle();
        if (!lifecycle) throw new Error("This Teto wasn't started in a way that can restart itself.");
        const { message } = await lifecycle.restart(mode, { reason: call.args || undefined, channelId: call.event.channel_id });
        await this.reply(call, `🔄 ${message}`);
      },
      nuke: (call) =>
        this.deps.nuke.run(call.event, call.person, call.botUserId, call.args || undefined, call.threadEntry),
      voice: (call, command) => this.deps.voice.handleVoiceCommand(call.event, command),
    };
  }

  private stopChat(call: CommandCall, chat: Chat | undefined, thread: PersistedThreadSession | null, laneKey: string): void {
    const { event } = call;
    const jobs = this.deps.jobs();
    if (!thread) this.deps.voice.stopSpeaking(event.guild_id);
    const activeRequestId = chat?.activeTurn?.jobRequestId ?? null;
    const runningNote = (ids: string[] | undefined) =>
      ids && ids.length > 0
        ? ` ${ids.length} background job${ids.length === 1 ? " is" : "s are"} still running (${ids.map((id) => `\`${id}\``).join(", ")}); \`!jobs stop <id>\` ends one.`
        : "";
    let reply: string;
    if (chat?.interrupt()) {
      const cancelled = activeRequestId ? jobs?.cancelRequest(activeRequestId, "Stopped with !stop.") : null;
      reply = `⏹ Stopped.${runningNote(cancelled?.runningJobIds)}`;
    } else {
      const target = jobs?.findStopTarget(laneKey, event.reply_to_message_id);
      const cancelled = target ? jobs?.cancelRequest(target.id, "Stopped with !stop.") : null;
      reply = cancelled
        ? `⏹ Stopped waiting on that request.${runningNote(cancelled.runningJobIds)}`
        : thread
          ? "Nothing is currently running in this thread."
          : "Nothing is currently running.";
    }
    void this.deps.outbox.send(event.channel_id, reply, event.id);
  }

  /** `!stop @name` outside that person's threads: stops every reply they have in progress. */
  private stopEverythingFor(call: CommandCall): void {
    let stopped = 0;
    for (const chat of this.deps.chats.of(call.targetUserId)) {
      const requestId = chat.activeTurn?.jobRequestId;
      if (!chat.interrupt()) continue;
      stopped += 1;
      if (requestId) this.deps.jobs()?.cancelRequest(requestId, "Stopped by an admin.");
    }
    void this.reply(
      call,
      stopped > 0
        ? `⏹ Stopped ${stopped} repl${stopped === 1 ? "y" : "ies"} in progress for <@${call.targetUserId}>. Background jobs keep running.`
        : `Nothing is currently running for <@${call.targetUserId}>.`,
    );
  }

  /** `!say`: an admin writes in any chat. It runs with that chat's access, and after the reply that's running there. */
  private async sayInChat(call: CommandCall, targetThread: PersistedThreadSession | null): Promise<void> {
    const { client, chats, threads } = this.deps;
    const { event, person, targeted } = call;
    const named = targeted ? null : /^<#(\d+)>\s*/.exec(call.args);
    const text = named ? call.args.slice(named[0].length) : call.args;
    if (!text && event.attachments.length === 0) {
      return this.reply(call, "Usage: `!say #thread <text>` · `!say @name <text>` for their main chat · `!say <text>` inside a thread");
    }
    const threadId = named?.[1] ?? event.channel_id;
    const thread = targeted ? targetThread : (threads.sessions.get(threadId) ?? null);
    if (!thread && !targeted) throw new Error(`I don't have a chat in <#${threadId}>. For someone's main chat, use \`!say @name <text>\`.`);
    const ownerId = thread?.owner_user_id ?? call.targetUserId;
    const busy = chats.for(ownerId, thread).working;
    if (!this.hasRoom(chats.for(ownerId, thread), event)) return;

    const elsewhere = thread && thread.thread_id !== event.channel_id ? thread : null;
    const said = elsewhere ? await postRequest(client, elsewhere, event, `💬 <@${person.userId}>`, text) : event;
    chats.for(ownerId, thread).sendBeforeQueued([
      { kind: "prompt", event: said, cleanedText: text, ...adminNote(person.userId, ownerId), threadId: thread?.thread_id },
    ]);
    this.deps.log(`[user:${person.userId}] !say in ${thread ? `thread:${thread.thread_id}` : `main:${ownerId}`}`);
    const notes = [elsewhere && `💬 Sent to <#${elsewhere.thread_id}>.`, busy && "⏳ I'll answer after what I'm doing in that chat."].filter(Boolean);
    if (notes.length > 0) await this.reply(call, notes.join(" "));
  }

  private hasRoom(chat: Chat, event: DiscordEventRecord): boolean {
    const { maxQueueSize } = this.deps.config;
    if (chat.hasRoom(maxQueueSize)) return true;
    void this.deps.outbox.send(
      event.channel_id,
      `Too many messages are queued in this chat (${maxQueueSize}). Wait for one to start, or use \`!queue clear\`.`,
      event.id,
    );
    return false;
  }

  /** Sends a message to the chat's model, either interrupting the current turn or waiting behind it. */
  sendMessage(
    event: DiscordEventRecord,
    person: Person,
    threadEntry: PersistedThreadSession | null,
    text: string,
    queued: boolean,
    note?: string,
  ): void {
    const { config, chats } = this.deps;
    const chat = chats.for(person.userId, threadEntry);
    if (!this.hasRoom(chat, event)) return;
    const queueMode = queued || config.interruptOnNewMessage === false ? "queued" : "interrupt";
    const waitForRequests = queueMode === "queued" ? (this.deps.jobs()?.openRequestIds(chat.key) ?? []) : [];
    chat.send({
      kind: "prompt",
      event,
      cleanedText: text,
      ...(note ? { note } : {}),
      threadId: threadEntry?.thread_id,
      queueMode,
      ...(waitForRequests.length > 0 ? { waitForRequests } : {}),
    });
  }

  /** `!queue list` and `!queue clear` */
  private async manageQueue(call: CommandCall, chats: Array<Chat | undefined>, clear: boolean): Promise<void> {
    const { event, targeted } = call;
    const whose = targeted ? ` from <@${call.targetUserId}>` : "";
    const pending = chats
      .flatMap((chat) => chat?.queuedMessages() ?? [])
      .filter((item) => targeted || item.event.channel_id === event.channel_id);
    if (pending.length === 0) {
      await this.reply(call, targeted ? `No queued messages${whose}.` : "Your queue is empty in this chat.");
      return;
    }
    if (clear) {
      for (const chat of chats) chat?.remove(new Set(pending));
      await this.reply(call, `Cleared ${pending.length} queued message${pending.length === 1 ? "" : "s"}${whose}.`);
      return;
    }
    const lines = pending.map((item, i) => {
      const text = item.cleanedText || item.event.attachments.map((a) => a.filename).join(", ");
      const preview = this.deps.redact(text).replace(/\s+/g, " ").replace(/`/g, "'");
      const waiting = this.deps.mustWait(item) ? " *(waits for the current request to finish)*" : "";
      const where = targeted ? ` in <#${item.event.channel_id}>` : "";
      return `${i + 1}. \`${preview.length > 100 ? preview.slice(0, 99) + "…" : preview}\`${where}${waiting}`;
    });
    await this.reply(call, `**Queued messages${whose} (${pending.length})**\n${lines.join("\n")}`);
  }
}
