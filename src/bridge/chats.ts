import type { Actor } from "../access/policy.js";
import type { RolePermissionProfile } from "../access/roles.js";
import type { UserRole } from "../core/config.js";
import { laneKeyForMain } from "../jobs/job-types.js";
import { Chat, type ChatHost, type ChatRef, type Person, type QueueGate, type QueueItem } from "./chat.js";
import type { PersistedThreadSession } from "./store.js";

/** What waits for Copilot in each chat. It's saved, so a restart or crash doesn't lose it. */
export type QueuedMessages = Array<{ laneKey: string; items: QueueItem[] }>;

export interface ChatsDeps {
  /** Every known thread, open or not. */
  readonly threads: ReadonlyMap<string, PersistedThreadSession>;
  readonly idleTimeoutMs: number;
  /** What Copilot can reach when it works for this person with this role. */
  accessFor(role: UserRole, userId: string): RolePermissionProfile;
  readonly store: { readQueuedMessages(): QueuedMessages; saveQueuedMessages(chats: QueuedMessages): void };
  readonly host: Omit<ChatHost, "gate" | "closed" | "queueChanged">;
}

export function actorOf(person: Person): Actor {
  return { userId: person.userId, role: person.role };
}

/** Everyone's chats, and what applies to all of them around a restart. */
export class Chats {
  readonly people = new Map<string, Person>();
  private readonly mains = new Map<string, Chat>();
  private readonly openThreads = new Map<string, Chat>();
  private readonly host: ChatHost;
  private stopped = false;
  private paused = false;
  /** A full restart is waiting for running replies, so `!queue` messages and automatic work wait until after it. */
  private holding = false;
  /** From the previous process. They start once its running turns are attached again. */
  private held: QueuedMessages;
  private saving = false;
  private restoring = false;

  constructor(private readonly deps: ChatsDeps) {
    this.held = deps.store.readQueuedMessages();
    this.host = {
      ...deps.host,
      gate: () => this.gate(),
      queueChanged: () => this.queueChanged(),
      closed: (chat) => {
        if (chat.threadId) this.openThreads.delete(chat.threadId);
      },
    };
  }

  private gate(): QueueGate {
    if (this.stopped || this.paused || this.restoring) return "closed";
    return this.holding ? "direct-only" : "open";
  }

  add(person: Person, sessionId: string | null): void {
    this.people.set(person.userId, person);
    this.mains.set(person.userId, new Chat(person, null, this.host, 0, this.accessOf({ person, thread: null }), sessionId));
  }

  main(userId: string): Chat {
    const chat = this.mains.get(userId);
    if (!chat) throw new Error(`User ${userId} isn't set up in Teto.`);
    return chat;
  }

  /** What Copilot can reach in someone's sandbox, whatever their role. */
  sandboxAccess(userId: string): RolePermissionProfile {
    return this.deps.accessFor("user", userId);
  }

  /** What Copilot can reach in a chat, whether or not it's open. */
  accessOf({ person, thread }: ChatRef): RolePermissionProfile {
    return thread?.sandboxed ? this.sandboxAccess(person.userId) : this.deps.accessFor(person.role, person.userId);
  }

  /** The access Copilot has when it works for someone in a channel or thread. Null for people who can't use Teto. */
  roleIn(userId: string, channelId: string | null): UserRole | null {
    const person = this.people.get(userId);
    const thread = (channelId && this.deps.threads.get(channelId)) || null;
    return person ? this.accessOf({ person, thread }).role : null;
  }

  /** Whoever a chat's Copilot acts as: its owner, but never with more access than the chat has. Null if it's gone. */
  copilotActor(key: string, ownerUserId: string): Actor | null {
    if (!this.belongsTo(key, ownerUserId)) return null;
    const role = this.roleIn(ownerUserId, key.startsWith("thread:") ? key.slice("thread:".length) : null);
    return role && { userId: ownerUserId, role };
  }

  /** Opens a thread's chat. It always runs as the thread's owner. */
  thread(entry: PersistedThreadSession): Chat {
    const open = this.openThreads.get(entry.thread_id);
    if (open) {
      // Whoever asked is about to use it, so it mustn't close in the meantime.
      if (open.idle) open.closeWhenUnused();
      return open;
    }
    const { person } = this.main(entry.owner_user_id);
    const chat = new Chat(person, entry, this.host, this.deps.idleTimeoutMs, this.accessOf({ person, thread: entry }));
    this.openThreads.set(entry.thread_id, chat);
    return chat;
  }

  openThread(threadId: string): Chat | undefined {
    return this.openThreads.get(threadId);
  }

  /** The thread's chat, or the person's main chat when there's no thread. */
  for(userId: string, entry: PersistedThreadSession | null | undefined): Chat {
    return entry ? this.thread(entry) : this.main(userId);
  }

  /** Like `for`, but doesn't open a thread that isn't open. */
  ifOpen(userId: string, entry: PersistedThreadSession | null | undefined): Chat | undefined {
    return entry ? this.openThreads.get(entry.thread_id) : this.mains.get(userId);
  }

  all(): Chat[] {
    return [...this.mains.values(), ...this.openThreads.values()];
  }

  /** Someone's main chat and all their open threads. */
  of(userId: string): Chat[] {
    return this.all().filter((chat) => chat.person.userId === userId);
  }

  threads(): Chat[] {
    return [...this.openThreads.values()];
  }

  /** The chat behind a key such as `main:<user>` or `thread:<id>`, or null if it's gone. */
  byKey(key: string, open = false): Chat | null {
    if (key.startsWith("main:")) return this.mains.get(key.slice("main:".length)) ?? null;
    if (!key.startsWith("thread:")) return null;
    const entry = this.deps.threads.get(key.slice("thread:".length));
    if (!entry || !this.mains.has(entry.owner_user_id)) return null;
    return open ? this.thread(entry) : (this.openThreads.get(entry.thread_id) ?? null);
  }

  belongsTo(key: string, userId: string): boolean {
    if (!this.mains.has(userId)) return false;
    if (key.startsWith("thread:")) return this.deps.threads.get(key.slice("thread:".length))?.owner_user_id === userId;
    return key === laneKeyForMain(userId);
  }

  get idle(): boolean {
    return this.all().every((chat) => chat.idle);
  }

  /** While on, only messages people send directly still start. */
  setHolding(on: boolean): void {
    this.holding = on;
    if (!on) for (const chat of this.all()) chat.start();
  }

  /** Starts nothing new from now on. */
  pause(): void {
    this.paused = true;
  }

  /** Several changes at once are saved together. */
  private queueChanged(): void {
    if (this.saving || this.stopped) return;
    this.saving = true;
    queueMicrotask(() => {
      this.saving = false;
      if (!this.stopped) this.saveQueued();
    });
  }

  /** This message is being answered, or will be. */
  has(messageId: string): boolean {
    return this.all().some(
      (chat) =>
        chat.activeTurn?.question?.messageId === messageId ||
        chat.pending().some((item) => "event" in item && item.event.id === messageId),
    );
  }

  private saveQueued(): void {
    const queued = this.all().map((chat) => ({ laneKey: chat.key, items: chat.pending() }));
    this.deps.store.saveQueuedMessages([...this.held, ...queued.filter(({ items }) => items.length > 0)]);
  }

  /** The manager already has this message. A crash can come before that is saved, and it would run twice. */
  alreadyRunning(messageId: string): void {
    this.held = this.held
      .map(({ laneKey, items }) => ({ laneKey, items: items.filter((i) => !("event" in i) || i.event.id !== messageId) }))
      .filter(({ items }) => items.length > 0);
    this.queueChanged();
  }

  /** Messages from the previous process that haven't been put back yet. */
  heldMessageIds(): Set<string> {
    return new Set(this.held.flatMap(({ items }) => items.flatMap((item) => ("event" in item ? [item.event.id] : []))));
  }

  /** Puts back what was queued when the previous process ended. Nothing starts before `addMore` added its own work. */
  restoreQueued(restored: (items: QueueItem[]) => void, addMore: () => void): void {
    if (this.stopped) return;
    this.restoring = true;
    try {
      this.putBack(restored);
      addMore();
    } finally {
      this.restoring = false;
    }
    for (const chat of this.all()) chat.start();
  }

  private putBack(restored: (items: QueueItem[]) => void): void {
    if (this.held.length === 0) return;
    this.queueChanged();
    for (const { laneKey, items } of this.held.splice(0)) {
      const chat = this.byKey(laneKey, true);
      if (!chat) {
        this.host.log(`[${laneKey}] Dropped ${items.length} queued message(s): the chat no longer exists.`);
        continue;
      }
      restored(items);
      chat.sendBeforeQueued(items);
      this.host.log(`[${laneKey}] Restored ${items.length} queued message(s) after a restart`);
    }
  }

  /** Lets go of every chat. Running replies continue in the manager. */
  stop(): void {
    this.saveQueued();
    this.stopped = true;
    for (const chat of this.all()) chat.detach();
    this.openThreads.clear();
  }
}
