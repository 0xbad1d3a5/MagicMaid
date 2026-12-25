import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { CopilotBridgeDiscordClient, PromptScheduledContext } from "../bridge/helpers.js";
import { MAX_MESSAGE_LENGTH } from "../discord/rest-client.js";
import { splitDiscordMessage } from "./format.js";
import { formatDiscordTables, type RenderedTableFile, type TablePngRenderer } from "./tables.js";

const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000];
const GIVE_UP_AFTER_MS = 24 * 60 * 60 * 1000;
const INTERRUPTED = "⚠️ I was interrupted and may have done part of this. Ask me to check before starting over.";
const REPORT_INTERRUPTED = "⚠️ I was interrupted while writing this report.";

/** The scheduled run a result belongs to. It's recorded once the result is posted. */
export interface AnsweredSchedule {
  context: PromptScheduledContext;
  prompt_id?: string;
  error: string | null;
}

export interface PostedResult {
  channelId: string;
  messageId: string | null;
  text: string;
  finishedAt: string;
}

/** Something Teto still has to post. Without `answer`, Copilot is still working on it. */
export interface OwedAnswer {
  channel_id: string;
  user_id?: string;
  started_at?: string;
  /** The message it replies to. */
  reply_to?: string;
  /** A placeholder that the answer replaces, such as "Preparing my report…". */
  message_id?: string;
  answer?: {
    id: string;
    text: string;
    finished_at: string;
    /** How many parts Discord has confirmed. */
    posted: number;
    first_message_id?: string;
    schedule?: AnsweredSchedule;
  };
}

export interface NewAnswer {
  /** The same answer always needs the same ID, so it isn't posted twice after a restart. */
  id?: string | null;
  channelId: string;
  replyTo?: string;
  /** A message from `reserve` that the answer replaces. */
  placeholderId?: string;
  text: string;
  schedule?: AnsweredSchedule;
}

export interface OwedAnswersDeps {
  readonly client: Pick<CopilotBridgeDiscordClient, "sendMessage" | "editMessage" | "deleteMessage">;
  readonly store: { readOwedAnswers(): OwedAnswer[]; saveOwedAnswers(answers: OwedAnswer[]): void };
  readonly renderPng?: TablePngRenderer;
  readonly retryDelaysMs?: readonly number[];
  readonly schedules?: {
    /** A previous process ran it, but its result still has to be posted. */
    pending(schedule: AnsweredSchedule): void;
    /** Discord has the result, or refused it if there's no message ID. */
    record(schedule: AnsweredSchedule, result: PostedResult): Promise<void>;
  };
  /** Nothing is being posted any more. */
  settled?(): void;
  log(message: string): void;
}

interface Delivery {
  /** Settles once it's posted, or Discord turned out to have problems and it has to wait. */
  readonly tried: Promise<void>;
  /** The first message's ID, or null if Discord refused some of it or Teto is stopping. */
  readonly posted: Promise<string | null>;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
/** Scheduled prompts and some voice requests have made-up ones. */
export const validId = (id: string | undefined) => (id && /^\d{17,22}$/.test(id) ? id : undefined);

/** Anything else is Discord refusing the request, and asking again won't change that. */
export function isTemporary(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" && (status === 0 || status === 429 || status >= 500);
}

/**
 * Every answer from the moment Copilot starts on it until Discord has all of it. The list is on disk, so
 * an outage, a restart or a crash doesn't lose an answer.
 */
export class OwedAnswers {
  private entries: OwedAnswer[] | null = null;
  /** From a previous process, and not picked up yet. */
  private readonly leftovers = new Set<OwedAnswer>();
  private readonly lastInChannel = new Map<string, Delivery & { finished: boolean }>();
  private readonly stopping = new AbortController();
  private delivering = 0;

  constructor(private readonly deps: OwedAnswersDeps) {}

  /** Read on first use, because the previous process writes it until this one takes over. */
  private get list(): OwedAnswer[] {
    if (!this.entries) {
      this.entries = this.deps.store.readOwedAnswers();
      for (const entry of this.entries) this.leftovers.add(entry);
    }
    return this.entries;
  }

  get idle(): boolean {
    return this.delivering === 0;
  }

  private save(): void {
    if (!this.stopping.signal.aborted) this.deps.store.saveOwedAnswers(this.list);
  }

  private remove(isGone: (entry: OwedAnswer) => boolean): void {
    const kept = this.list.filter((entry) => !isGone(entry));
    if (kept.length === this.list.length) return;
    this.entries = kept;
    this.save();
  }

  /** Copilot is working on an answer to this message. */
  started(entry: { channelId: string; userId: string; replyTo: string }): void {
    if (!validId(entry.replyTo)) return;
    const known = this.list.find((e) => e.reply_to === entry.replyTo);
    if (known) {
      if (!known.answer) this.leftovers.delete(known);
      return;
    }
    this.add({ channel_id: entry.channelId, user_id: entry.userId, reply_to: entry.replyTo });
  }

  /** The answer will replace this message. */
  reserve(placeholderId: string, entry: { channelId: string; userId: string }): void {
    this.add({ channel_id: entry.channelId, user_id: entry.userId, message_id: placeholderId });
  }

  private add(entry: OwedAnswer): void {
    this.list.push({ ...entry, started_at: new Date().toISOString() });
    this.save();
  }

  /** There won't be an answer to this message, or in this placeholder, after all. */
  forget(messageId: string): void {
    this.remove((entry) => !entry.answer && (entry.reply_to === messageId || entry.message_id === messageId));
  }

  /** For channels and threads that no longer exist. */
  forgetIn(isGone: (channelId: string) => boolean): void {
    this.remove((entry) => isGone(entry.channel_id));
  }

  /** A matching channel where a finished answer isn't fully posted yet. */
  unpostedIn(matches: (channelId: string) => boolean): string | undefined {
    return this.list.find((entry) => entry.answer && matches(entry.channel_id))?.channel_id;
  }

  /** Saves a finished answer, then posts it. */
  post(answer: NewAnswer): Delivery {
    const id = answer.id ?? randomUUID();
    const { placeholderId, replyTo } = answer;
    let entry =
      this.list.find((e) => e.answer?.id === id) ??
      this.list.find((e) => !e.answer && (placeholderId ? e.message_id === placeholderId : replyTo && e.reply_to === replyTo));
    if (!entry) {
      entry = { channel_id: answer.channelId, message_id: placeholderId, reply_to: validId(replyTo) };
      this.list.push(entry);
    }
    this.leftovers.delete(entry);
    entry.answer ??= {
      id,
      text: answer.text,
      finished_at: new Date().toISOString(),
      posted: 0,
      schedule: answer.schedule,
    };
    this.save();
    return this.deliver(entry);
  }

  /**
   * Carries on with what the previous process left behind. `isHandled` is true for messages that get an answer anyway,
   * such as ones that were still queued. While that isn't known, it's null, and only finished answers are posted.
   */
  async resume(isHandled: ((messageId: string) => boolean) | null): Promise<void> {
    const left = this.list.filter((entry) => this.leftovers.has(entry) && (entry.answer || isHandled));
    const deliveries: Array<Promise<void>> = [];
    for (const entry of left) {
      this.leftovers.delete(entry);
      if (!entry.answer) {
        const { message_id: placeholderId, reply_to } = entry;
        if (!placeholderId && (!reply_to || isHandled!(reply_to))) {
          this.remove((e) => e === entry);
          continue;
        }
        entry.answer = {
          id: `interrupted:${placeholderId ?? reply_to}`,
          text: placeholderId ? REPORT_INTERRUPTED : INTERRUPTED,
          finished_at: new Date().toISOString(),
          posted: 0,
        };
        this.save();
      }
      if (entry.answer.schedule) this.deps.schedules?.pending(entry.answer.schedule);
      deliveries.push(this.deliver(entry).tried);
    }
    await Promise.all(deliveries);
  }

  /** One at a time per channel, so parts of different answers don't mix. */
  private deliver(entry: OwedAnswer): Delivery {
    const before = this.lastInChannel.get(entry.channel_id);
    let tried!: () => void;
    const delivery = { finished: false, tried: new Promise<void>((resolve) => (tried = resolve)) } as Delivery & { finished: boolean };
    // If the one before has to wait for Discord, so does this one.
    void before?.tried.then(() => before.finished || tried());
    this.delivering += 1;
    const posted = (before?.posted ?? Promise.resolve(null))
      .then(() => this.postParts(entry, tried))
      .catch((err) => {
        this.deps.log(`Failed to post an answer in ${entry.channel_id}: ${errorText(err)}`);
        return null;
      })
      .finally(() => {
        delivery.finished = true;
        this.delivering -= 1;
        if (this.lastInChannel.get(entry.channel_id) === delivery) this.lastInChannel.delete(entry.channel_id);
        tried();
        this.deps.settled?.();
      });
    Object.assign(delivery, { posted });
    this.lastInChannel.set(entry.channel_id, delivery);
    return delivery;
  }

  private async postParts(entry: OwedAnswer, waiting: () => void): Promise<string | null> {
    const { client, renderPng, log } = this.deps;
    const answer = entry.answer!;
    // After a restart, the manager can hand over an answer that was already carried on with.
    if (!this.list.includes(entry)) return answer.first_message_id ?? null;
    const { sections } = await formatDiscordTables(answer.text, { renderPng, onLog: log });
    const parts = sections.flatMap(({ text, file }) => {
      const chunks = text ? splitDiscordMessage(text, MAX_MESSAGE_LENGTH) : [""];
      return chunks.map((chunk, i) => ({ text: chunk, file: i === chunks.length - 1 ? file : undefined }));
    });

    let complete = true;
    for (let i = answer.posted; i < parts.length; i++) {
      const id = await this.retry(entry, waiting, () => this.postPart(entry, i, parts[i].text, parts[i].file));
      // The next process carries on from the last part that was saved.
      if (this.stopping.signal.aborted) return null;
      if (!id) complete = false;
      else if (i === 0) answer.first_message_id = id;
      answer.posted = i + 1;
      this.save();
    }
    if (entry.message_id && entry.message_id !== answer.first_message_id) {
      await this.retry(entry, waiting, async () => client.deleteMessage?.(entry.channel_id, entry.message_id!));
      if (this.stopping.signal.aborted) return null;
    }
    const messageId = complete ? (answer.first_message_id ?? null) : null;
    if (answer.schedule) {
      waiting();
      const result = { channelId: entry.channel_id, messageId, text: answer.text, finishedAt: answer.finished_at };
      await this.deps.schedules?.record(answer.schedule, result).catch((err) => log(`Couldn't record a scheduled run: ${errorText(err)}`));
    }
    this.remove((e) => e === entry);
    return messageId;
  }

  private async postPart(entry: OwedAnswer, index: number, text: string, file?: RenderedTableFile): Promise<string> {
    const { client, log } = this.deps;
    const files = file ? [file] : undefined;
    if (index === 0 && entry.message_id) {
      try {
        await client.editMessage(entry.channel_id, entry.message_id, text, { suppressEmbeds: true, files });
        return entry.message_id;
      } catch (err) {
        if (isTemporary(err)) throw err;
        log(`Couldn't fill in message ${entry.message_id}, so it's posted as a new one: ${errorText(err)}`);
      }
    }
    const sent = await client.sendMessage(entry.channel_id, text, {
      replyToMessageId: index === 0 ? entry.reply_to : undefined,
      suppressEmbeds: true,
      files,
      // Discord recognizes a repeat by this, for example when it posted a part but its confirmation got lost.
      nonce: createHash("sha256").update(`${entry.answer!.id}:${index}`).digest("hex").slice(0, 24),
      retry: false,
    });
    return sent.id;
  }

  /** Null if Discord refused it, or had problems for too long. */
  private async retry<T>(entry: OwedAnswer, waiting: () => void, action: () => Promise<T>): Promise<T | null> {
    const { signal } = this.stopping;
    const delays = this.deps.retryDelaysMs ?? RETRY_DELAYS_MS;
    for (let attempt = 0; !signal.aborted; attempt++) {
      try {
        return await action();
      } catch (err) {
        const age = Date.now() - Date.parse(entry.answer!.finished_at);
        if (!isTemporary(err) || age > GIVE_UP_AFTER_MS) {
          this.deps.log(`Failed to post an answer in ${entry.channel_id}: ${errorText(err)}`);
          return null;
        }
        if (attempt === 0) this.deps.log(`An answer in ${entry.channel_id} has to wait for Discord: ${errorText(err)}`);
        waiting();
        await sleep(delays[Math.min(attempt, delays.length - 1)], undefined, { signal }).catch(() => {});
      }
    }
    return null;
  }

  /** The next process posts what's left. */
  stop(): void {
    this.stopping.abort();
  }
}
