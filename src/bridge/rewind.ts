import { createReadStream, existsSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { DiscordEventRecord } from "../discord/events.js";
import type { JobManager } from "../jobs/job-manager.js";
import type { Outbox } from "../replies/outbox.js";
import type { Chat } from "./chat.js";
import type { CopilotBridgeDiscordClient } from "./helpers.js";

/** How far apart Discord's clock and this PC's can be. */
const CLOCK_TOLERANCE_MS = 2_000;
/** Parts of one answer follow each other faster than this. */
const MAX_PART_GAP_MS = 60_000;
const DISCORD_EPOCH_MS = 1_420_070_400_000n;

const sentAt = (messageId: string) => Number((BigInt(messageId) >> 22n) + DISCORD_EPOCH_MS);

/** Its message is the reply. */
class CannotRewind extends Error {}

export interface RewindDeps {
  readonly client: Pick<CopilotBridgeDiscordClient, "getMessages">;
  readonly outbox: Outbox;
  /** Copilot's folder with one subfolder per saved session. */
  readonly sessionStateDir: string;
  jobs(): JobManager | null;
  /** Copies a session up to an event, without that event. Returns the copy's ID. */
  fork(sessionId: string, toEventId: string): Promise<string>;
  log(message: string): void;
}

/** `!rewind`: takes a chat back to one of Teto's answers. The chat moves to a copy, so the original is never changed. */
export class Rewinder {
  constructor(private readonly deps: RewindDeps) {}

  /** Stops the running reply once it's clear that it came after the answer. */
  async interruptIfPossible(chat: Chat, event: DiscordEventRecord): Promise<void> {
    const running = chat.activeTurn;
    if (!running) return;
    // Its prompt isn't saved yet, so the answer can look like the latest one.
    const starting = chat.starting !== null;
    const { nextEventId } = await this.findPoint(chat, event);
    if ((nextEventId || starting) && chat.activeTurn === running) chat.interrupt();
  }

  async run(chat: Chat, event: DiscordEventRecord): Promise<void> {
    const reply = (text: string) => this.deps.outbox.send(event.channel_id, text, event.id);
    const notes: string[] = [];
    try {
      const { nextEventId, askedAt } = await this.findPoint(chat, event);
      if (!nextEventId) throw new CannotRewind("That's already my latest answer in this conversation.");
      const copy = await this.deps.fork(chat.sessionId!, nextEventId);

      // Before switching, so that a restart in between can't leave them behind in the rewound chat.
      const dropped = chat.dropMessages((queued) => Date.parse(queued.event.timestamp) < Date.parse(event.timestamp));
      const jobs = this.deps.jobs()?.cancelLane(chat.key, "The conversation was rewound with !rewind.", askedAt) ?? [];
      if (dropped > 0) notes.push(`-# Removed ${dropped} queued message${dropped === 1 ? "" : "s"}.`);
      if (jobs.length > 0) {
        notes.push(`-# Stopped waiting for ${jobs.map((id) => `\`${id}\``).join(", ")}, still running. \`!jobs stop <id>\` ends one.`);
      }

      const sessionId = await chat.worker.switchSession(copy);
      this.deps.log(`${chat.label} Rewound from Copilot session ${chat.sessionId} to ${sessionId}`);
      chat.useSession(sessionId);
      chat.touch();
      chat.lastError = null;
      const answer = `https://discord.com/channels/${event.guild_id}/${event.channel_id}/${event.reply_to_message_id}`;
      notes.unshift(`⏪ Back to [this answer](<${answer}>). I've forgotten everything after it, but files and other changes stay as they are.`);
    } catch (err) {
      if (err instanceof CannotRewind) {
        notes.unshift(err.message);
      } else {
        this.deps.log(`${chat.label} Rewind failed: ${err instanceof Error ? err.message : String(err)}`);
        notes.unshift("⚠️ Something went wrong, so I couldn't go back. I still remember everything.");
      }
    }
    await reply(notes.join("\n"));
  }

  /** The saved prompt after an answer (null if there is none), and when the answered one was sent. */
  private async findPoint(chat: Chat, event: DiscordEventRecord): Promise<{ nextEventId: string | null; askedAt: number }> {
    const answerId = event.reply_to_message_id;
    if (!answerId) throw new CannotRewind("Reply to one of my answers with `!rewind` to go back to it.");
    const notMine = () => new CannotRewind("That message isn't an answer from this conversation, so I can't go back to it.");
    const answer = await this.findAnswer(event.channel_id, answerId);
    if (!answer || !chat.sessionId) throw notMine();
    const { questionId } = answer;
    const prompts = await this.readPrompts(chat.sessionId);
    // Not every message with this ID counts: someone else's question can be quoted here.
    const question = new RegExp(`(?:<request-|^\\[Discord message )[^\\n]* message_id="?${questionId}\\b`);
    const isAnswered = prompts.map(({ content }) => question.test(content));
    // Scheduled results aren't replies. In a thread, everything belongs to the same conversation anyway.
    if (questionId ? !isAnswered.includes(true) : !chat.thread) throw notMine();

    const answeredAt = sentAt(answerId);
    let index = prompts.filter(({ at }) => at <= answeredAt + CLOCK_TOLERANCE_MS).length - 1;
    if (index < 0) throw notMine();
    // One that starts this close to the answer is most likely the next one: a queued message, or a wake-up for the same request.
    while (index > 0 && prompts[index].at > answeredAt - CLOCK_TOLERANCE_MS && (!questionId || isAnswered.indexOf(true) < index)) index -= 1;
    return { nextEventId: prompts[index + 1]?.id ?? null, askedAt: prompts[index].at };
  }

  /** Which message an answer replies to. Only the first part of a long answer is a reply. */
  private async findAnswer(channelId: string, answerId: string): Promise<{ questionId: string | null } | null> {
    const page = await this.deps.client.getMessages?.(channelId, { before: String(BigInt(answerId) + 1n), limit: 50 });
    const answer = page?.messages.find((m) => m.id === answerId);
    if (!answer?.author.bot) return null;
    let part = answer;
    for (const earlier of page!.messages.filter((m) => m.author.id === answer.author.id && BigInt(m.id) < BigInt(answerId))) {
      if (part.reply_to_message_id || sentAt(part.id) - sentAt(earlier.id) > MAX_PART_GAP_MS) break;
      part = earlier;
    }
    return { questionId: part.reply_to_message_id };
  }

  private async readPrompts(sessionId: string): Promise<Array<{ id: string; at: number; content: string }>> {
    const file = path.join(this.deps.sessionStateDir, sessionId, "events.jsonl");
    if (!existsSync(file)) return [];
    const prompts: Array<{ id: string; at: number; content: string }> = [];
    for await (const line of readline.createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity })) {
      if (!line.slice(0, 100).includes('"user.message"')) continue;
      const { id, timestamp, agentId, data } = JSON.parse(line);
      // Copilot's own helpers get prompts too.
      if (!agentId && typeof data?.content === "string") prompts.push({ id, at: Date.parse(timestamp), content: data.content });
    }
    return prompts;
  }
}
