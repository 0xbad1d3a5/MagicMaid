import type { AcpClientLike } from "../acp/acp-daemon-protocol.js";
import type { AcpImageAttachment, AcpModelSettings } from "../acp/copilot-acp.js";
import type { RolePermissionProfile } from "../access/roles.js";
import type { UserRole } from "../core/config.js";
import type { DiscordEventRecord } from "../discord/events.js";
import { laneKeyForMain, laneKeyForThread } from "../jobs/job-types.js";
import type { TurnProgress } from "../replies/format.js";
import type { PromptScheduledContext, PromptVoiceContext } from "./helpers.js";
import type { PersistedThreadSession } from "./store.js";

/** Someone who may use Teto. */
export interface Person {
  readonly userId: string;
  /** What they may ask Teto to do. What Copilot can reach is decided per chat. */
  readonly role: UserRole;
  /** Model settings of their main chat, which new threads start with. */
  settings: AcpModelSettings;
  hasCustomSettings: boolean;
  processedCount: number;
  lastRunAt: string | null;
}

/** Someone's main chat (no thread) or one of their threads, whether or not it's open. */
export interface ChatRef {
  readonly person: Person;
  readonly thread: PersistedThreadSession | null;
}

export type QueueItem =
  | {
      kind: "prompt";
      event: DiscordEventRecord;
      /** What the person wrote. */
      cleanedText: string;
      /** What Copilot has to know about it, from Teto. */
      note?: string;
      /** Where it came from, with names that people chose. */
      labels?: Record<string, string>;
      queueMode?: "queued" | "interrupt";
      threadId?: string;
      voiceContext?: PromptVoiceContext;
      scheduledContext?: PromptScheduledContext;
      images?: AcpImageAttachment[];
      /** `!queue` items wait until these background-job requests are answered. */
      waitForRequests?: string[];
    }
  | { kind: "continuation"; requestId: string; threadId?: string }
  | { kind: "reset"; event: DiscordEventRecord; threadId?: string }
  | { kind: "rewind"; event: DiscordEventRecord }
  | { kind: "reset_sandbox"; event: DiscordEventRecord }
  | { kind: "apply_settings" }
  | { kind: "refresh_models"; event: DiscordEventRecord };

export type PromptItem = Extract<QueueItem, { kind: "prompt" }>;

/** A reply in progress. */
export interface ActiveTurn {
  channelId: string;
  /** Who wrote the message there. Null if nobody did, such as for schedules and voice. */
  authorId: string | null;
  abortController: AbortController;
  progress: TurnProgress;
  interrupted: boolean;
  /** The message it answers. Null when nothing is shown while it runs, such as for schedules. */
  question: { guildId: string | null; messageId: string } | null;
  /** Background-job request this turn works on (null when jobs are disabled or not applicable). */
  jobRequestId: string | null;
}

/** `direct-only` starts just what people send directly, not `!queue` messages or automatic work. */
export type QueueGate = "open" | "direct-only" | "closed";

/** What a chat needs from the rest of Teto. */
export interface ChatHost {
  gate(): QueueGate;
  run(chat: Chat, item: QueueItem): Promise<void>;
  /** True while a `!queue` message still waits for the background work it was queued behind. */
  mustWait(item: QueueItem): boolean;
  /** What the chat is doing or waiting for may have changed. */
  statusChanged(): void;
  /** A running reply was told to stop. */
  interrupted(turn: ActiveTurn): void;
  /** What `pending` returns has changed. */
  queueChanged(): void;
  dropped(items: QueueItem[]): void;
  createWorker(chat: Chat): AcpClientLike;
  saveSession(chat: Chat): void;
  /** The chat stopped running things, for now. */
  settled(chat: Chat): void;
  closed(chat: Chat): void;
  /** After closing, once its Copilot process is gone. */
  processEnded(chat: Chat): void;
  log(message: string): void;
}

const isQueuedMessage = (item: QueueItem): item is PromptItem => item.kind === "prompt" && item.queueMode === "queued";

/** One conversation with Copilot: its queue, process, session and running reply. Only this class changes them. */
export class Chat implements ChatRef {
  readonly key: string;
  readonly label: string;
  lastError: string | null = null;
  activeTurn: ActiveTurn | null = null;
  private startingItem: QueueItem | null = null;
  private queue: QueueItem[] = [];
  /** `!queue` messages held back until the requests they wait for are answered. */
  private waiting: QueueItem[] = [];
  private running = false;
  private draining = false;
  /** How many `occupy` calls are running or waiting. The queue pauses for them. */
  private holds = 0;
  /** Settles once the queue pauses, or the last `occupy` is done. */
  private current: Promise<void> | null = null;
  private closed = false;
  private currentWorker: AcpClientLike | null = null;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly person: Person,
    readonly thread: PersistedThreadSession | null,
    private readonly host: ChatHost,
    /** Closes a thread's Copilot process after this long without use. 0 keeps it. */
    private readonly idleTimeoutMs: number,
    /** What Copilot can reach here. Less than its owner may do in a thread opened with `!sandbox`. */
    readonly access: RolePermissionProfile,
    private mainSessionId: string | null = null,
  ) {
    this.key = thread ? laneKeyForThread(thread.thread_id) : laneKeyForMain(person.userId);
    this.label = thread ? `[user:${person.userId}/thread:${thread.thread_id}]` : `[user:${person.userId}]`;
  }

  get threadId(): string | null {
    return this.thread?.thread_id ?? null;
  }

  get busy(): boolean {
    return this.running || this.holds > 0;
  }

  /** True while something is being dealt with, not counting what still waits in the queue. */
  get working(): boolean {
    return this.busy || this.draining;
  }

  /** Taken from the queue, but not yet running where it would survive a restart. */
  get starting(): QueueItem | null {
    return this.startingItem;
  }

  set starting(item: QueueItem | null) {
    this.startingItem = item;
    this.host.queueChanged();
  }

  get idle(): boolean {
    return !this.working && this.queue.length === 0;
  }

  get queueLength(): number {
    return this.queue.length;
  }

  /** The chat's Copilot process. It starts with the first prompt. */
  get worker(): AcpClientLike {
    if (this.closed) throw new Error("This chat was closed.");
    return (this.currentWorker ??= this.host.createWorker(this));
  }

  get sessionId(): string | null {
    return this.thread ? this.thread.session_id : this.mainSessionId;
  }

  useSession(sessionId: string | null | undefined): void {
    if (!sessionId || sessionId === this.sessionId) return;
    if (this.thread) this.thread.session_id = sessionId;
    else this.mainSessionId = sessionId;
    this.host.saveSession(this);
  }

  /** Notes that the chat was just used. */
  touch(): void {
    if (this.thread) this.thread.last_used_at = new Date().toISOString();
    this.host.saveSession(this);
  }

  hasRoom(limit: number): boolean {
    return this.queue.length + this.waiting.length < limit;
  }

  /** Adds something to do. A direct message interrupts the running reply and goes first. */
  send(item: QueueItem): void {
    const interrupts = item.kind === "prompt" && item.queueMode === "interrupt";
    if (interrupts && this.interrupt()) {
      this.host.log(`[user:${item.event.author.id}] Interrupted turn in ${item.event.channel_id} with message ${item.event.id}`);
    }
    // Resets and model changes that are already waiting still go first.
    const first = interrupts || item.kind === "rewind";
    const next = first ? this.queue.findIndex((i) => i.kind === "prompt" || i.kind === "continuation") : -1;
    this.queue.splice(next === -1 ? this.queue.length : next, 0, item);
    this.host.queueChanged();
    this.start();
  }

  /** Adds work behind what people sent directly, but ahead of `!queue` messages. Never interrupts. */
  sendBeforeQueued(items: readonly QueueItem[]): void {
    const firstQueued = this.queue.findIndex(isQueuedMessage);
    this.queue.splice(firstQueued === -1 ? this.queue.length : firstQueued, 0, ...items);
    this.host.queueChanged();
    this.start();
  }

  has(matches: (item: QueueItem) => boolean): boolean {
    return this.queue.some(matches);
  }

  /** `!queue` messages that haven't started. */
  queuedMessages(): PromptItem[] {
    return [...this.waiting, ...this.queue].filter(isQueuedMessage);
  }

  remove(items: ReadonlySet<QueueItem>): void {
    this.queue = this.queue.filter((item) => !items.has(item));
    this.waiting = this.waiting.filter((item) => !items.has(item));
    this.host.queueChanged();
  }

  /** Forgets every prompt that hasn't started. */
  dropPrompts(): void {
    const dropped = [...this.waiting, ...this.queue].filter((i) => i.kind === "prompt" || i.kind === "continuation");
    this.remove(new Set(dropped));
    this.host.dropped(dropped);
  }

  /** Messages from people that haven't started. */
  private unstartedMessages(): PromptItem[] {
    return [...this.waiting, ...this.queue].filter((item): item is PromptItem => item.kind === "prompt" && !item.scheduledContext);
  }

  /** Forgets matching messages from people that haven't started. Returns how many. */
  dropMessages(matches: (item: PromptItem) => boolean): number {
    const dropped = this.unstartedMessages().filter(matches);
    if (dropped.length === 0) return 0;
    this.remove(new Set(dropped));
    this.host.statusChanged();
    return dropped.length;
  }

  /** Replaces what a message says, if it's here and hasn't started. */
  editMessage(messageId: string, text: string, attachments: DiscordEventRecord["attachments"]): boolean {
    const item = this.unstartedMessages().find(({ event }) => event.id === messageId);
    if (!item) return false;
    item.cleanedText = text;
    item.event = { ...item.event, content: text, attachments };
    this.host.queueChanged();
    return true;
  }

  /** Moves waiting messages whose requests are answered back into the queue, in order. */
  releaseWaiting(): void {
    const ready = this.waiting.filter((item) => !this.host.mustWait(item));
    if (ready.length === 0) return;
    this.waiting = this.waiting.filter((item) => !ready.includes(item));
    this.sendBeforeQueued(ready);
    this.host.statusChanged();
  }

  /** Everything the next process has to carry on with. Wake-ups for background work are kept by the job manager. */
  pending(): QueueItem[] {
    const starting = this.starting ? [this.starting] : [];
    return [...starting, ...this.waiting, ...this.queue].filter((item) => item.kind !== "continuation");
  }

  /** Stops the running reply. Returns false when there is none. */
  interrupt(): boolean {
    const turn = this.activeTurn;
    if (!turn || turn.interrupted) return false;
    turn.interrupted = true;
    this.host.interrupted(turn);
    turn.abortController.abort();
    this.host.statusChanged();
    return true;
  }

  /** Works through the queue, unless that's already happening. */
  start(): void {
    this.keepOpen();
    if (!this.draining && this.holds === 0) this.current = this.drain();
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      for (let item = this.next(); item; item = this.next()) {
        if (this.host.mustWait(item)) {
          this.waiting.push(item);
          this.host.queueChanged();
          this.host.statusChanged();
          continue;
        }
        this.running = true;
        this.starting = item;
        try {
          await this.host.run(this, item);
        } catch (err) {
          this.host.log(`${this.label} Queue error: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          this.running = false;
          this.starting = null;
        }
      }
    } finally {
      this.draining = false;
      this.settle();
    }
  }

  private next(): QueueItem | undefined {
    const gate = this.host.gate();
    if (gate === "closed" || this.holds > 0) return undefined;
    if (gate === "open") return this.queue.shift();
    const direct = this.queue.findIndex(
      (item) => item.kind !== "continuation" && !(item.kind === "prompt" && (item.queueMode === "queued" || item.scheduledContext)),
    );
    return direct === -1 ? undefined : this.queue.splice(direct, 1)[0];
  }

  /** Runs something that didn't come from the queue: after what's running now, and before anything else in it. */
  occupy(work: () => Promise<void>): Promise<void> {
    this.keepOpen();
    const before = this.working ? this.current : null;
    this.holds += 1;
    const run = async () => {
      try {
        if (before) await before.catch(() => {});
        // Teto is restarting, so the next process does it.
        if (before && this.host.gate() === "closed") return;
        await work();
      } finally {
        this.holds -= 1;
        if (this.holds === 0 && this.queue.length > 0) this.start();
        else this.settle();
      }
    };
    return (this.current = run());
  }

  private settle(): void {
    if (this.idle) this.closeWhenUnused();
    this.host.settled(this);
  }

  private keepOpen(): void {
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = null;
  }

  /** Closes a thread's Copilot process once nobody has used it for a while. */
  closeWhenUnused(): void {
    this.keepOpen();
    if (!this.thread || this.idleTimeoutMs <= 0 || this.closed || this.host.gate() === "closed") return;
    this.closeTimer = setTimeout(() => {
      this.closeTimer = null;
      if (this.idle && this.waiting.length === 0 && !this.activeTurn) this.close("idle timeout");
    }, this.idleTimeoutMs);
    this.closeTimer.unref();
  }

  /** Stops everything and ends the Copilot process. The session can be opened again later. */
  close(reason: string): void {
    if (this.closed) return;
    this.keepOpen();
    this.queue.length = 0;
    this.waiting.length = 0;
    this.interrupt();
    this.activeTurn = null;
    const worker = this.currentWorker;
    this.currentWorker = null;
    this.closed = true;
    this.host.queueChanged();
    const ended = worker?.destroy ? worker.destroy() : worker?.stop();
    void Promise.resolve(ended).then(() => this.host.processEnded(this));
    this.host.closed(this);
    if (worker) this.host.log(`${this.label} Stopped the chat's Copilot process (${reason})`);
  }

  /** Lets go without stopping anything: running replies continue in the manager. */
  detach(): void {
    this.keepOpen();
    this.queue.length = 0;
    // Before the turn is dropped, so its client reports being detached rather than cancelled.
    this.currentWorker?.stop();
    this.activeTurn = null;
  }
}
