import { DiscordApiError, type DiscordClient, type DiscordEmbed, type MessageSummary } from "../discord/rest-client.js";

/** Messages are edited at least this often, also when nothing changed. */
const HEARTBEAT_MS = 5 * 60_000;
/** Well before Discord's links to uploaded pictures expire after 24 hours. */
const IMAGE_MAX_AGE_MS = 6 * 60 * 60_000;

/** What one Discord message shows. */
export interface CardMessage {
  embeds: DiscordEmbed[];
  /** The message is edited when this changes. */
  fingerprint: string;
  /** A PNG that one of the cards shows. It's only uploaded again when the key changes. */
  image?: { key: string; filename: string; data: Buffer };
}

interface Posted {
  id: string;
  /** Null if it isn't known what the message shows. */
  fingerprint: string | null;
  editedAtMs: number;
  image: { key: string; uploadedAtMs: number } | null;
}

export interface CardMessagesDeps {
  readonly channelId: string;
  readonly client: Pick<DiscordClient, "getMessages" | "sendMessage" | "editMessage" | "deleteMessage">;
  /** Whether a message in the channel is one of these, and not a banner or someone else's. */
  isCardMessage(message: MessageSummary): boolean;
  /** Whether it's below everything that belongs above the cards. */
  isInPlace(messageId: string): boolean;
  isStopped(): boolean;
  log(message: string): void;
}

/** Discord's IDs grow over time. */
export const compareIds = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

function isUnknownMessageError(err: unknown): boolean {
  if (!(err instanceof DiscordApiError)) return false;
  const isUnknownChannel = err.code === 10003;
  return err.code === 10008 || (err.status === 404 && !isUnknownChannel);
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const filesOf = ({ image }: CardMessage) => (image ? [{ filename: image.filename, data: image.data, contentType: "image/png" }] : undefined);

/**
 * Keeps a fixed number of messages with cards in a channel, always in the same order, and edits those that changed.
 * The first one says when that was, so it's always edited too.
 * Messages can't be moved, so if one goes missing, all of them are posted again.
 */
export class CardMessages {
  private posted: Posted[] = [];
  private posting = false;

  constructor(private readonly deps: CardMessagesDeps) {}

  /** Discord can announce a new message before it answers the request that posted it. */
  get isPosting(): boolean {
    return this.posting;
  }

  owns(messageId: string): boolean {
    return this.posted.some(({ id }) => id === messageId);
  }

  async publish(messages: readonly CardMessage[], force = false): Promise<void> {
    if (this.posted.length !== messages.length && !(await this.takeOver(messages.length))) return;
    const isDue = messages.map((message, i) => force || !this.posted[i] || this.isDue(this.posted[i], message));
    // The first one says when the last update was.
    isDue[0] = isDue.includes(true);
    const edits = await Promise.all(this.posted.map((posted, i) => (isDue[i] ? this.edit(posted, messages[i]) : "done")));
    if (edits.includes("missing")) {
      this.posted = [];
      if (!(await this.takeOver(messages.length))) return;
    }
    if (this.posted.length < messages.length) await this.postRest(messages);
  }

  /**
   * Finds the messages in the channel, for example after a restart, and deletes them if they aren't complete. Nothing
   * is posted without this check, because Discord may have accepted a message although the request failed.
   * Returns false if it couldn't be done.
   */
  private async takeOver(count: number): Promise<boolean> {
    const { client, channelId, isCardMessage, isInPlace, log } = this.deps;
    try {
      const { messages } = await client.getMessages(channelId, { limit: 100 });
      const found = messages.filter((m) => isCardMessage(m)).map((m) => m.id).sort(compareIds);
      const isUnfinished = found.length < count && found.length === this.posted.length && found.every((id) => this.owns(id));
      if (isUnfinished) return true;
      if (found.length === count && isInPlace(found[0])) {
        this.posted = found.map((id) => ({ id, fingerprint: null, editedAtMs: 0, image: null }));
        return true;
      }
      this.posted = [];
      for (const id of found) {
        await client.deleteMessage(channelId, id).catch((err: unknown) => {
          if (!isUnknownMessageError(err)) throw err;
        });
      }
      return true;
    } catch (err) {
      log(`Didn't post the status messages, because <#${channelId}> couldn't be checked: ${errorText(err)}`);
      return false;
    }
  }

  private isDue(posted: Posted, { fingerprint }: CardMessage): boolean {
    return posted.fingerprint !== fingerprint || Date.now() - posted.editedAtMs >= HEARTBEAT_MS;
  }

  private async edit(posted: Posted, message: CardMessage): Promise<"done" | "missing"> {
    const now = Date.now();
    const { fingerprint, image, embeds } = message;
    const isUploaded = image && posted.image?.key === image.key && now - posted.image.uploadedAtMs < IMAGE_MAX_AGE_MS;
    try {
      // Without an upload, the picture that's already there stays, so it doesn't flash.
      await this.deps.client.editMessage(this.deps.channelId, posted.id, "", {
        embeds,
        files: isUploaded ? undefined : filesOf(message),
        replaceAttachments: !isUploaded,
        repliedUser: false,
      });
      posted.fingerprint = fingerprint;
      posted.editedAtMs = now;
      if (!isUploaded) posted.image = image ? { key: image.key, uploadedAtMs: now } : null;
      return "done";
    } catch (err) {
      if (isUnknownMessageError(err)) {
        this.deps.log(`Status message ${posted.id} no longer exists, so all of them are posted again`);
        return "missing";
      }
      this.deps.log(`Failed to edit status message ${posted.id}, trying again later: ${errorText(err)}`);
      // Discord may have applied it anyway.
      posted.fingerprint = null;
      posted.image = null;
      return "done";
    }
  }

  private async postRest(messages: readonly CardMessage[]): Promise<void> {
    const { client, channelId, log } = this.deps;
    this.posting = true;
    try {
      for (const message of messages.slice(this.posted.length)) {
        if (this.deps.isStopped()) return;
        const { id } = await client.sendMessage(channelId, "", {
          silent: true,
          embeds: message.embeds,
          files: filesOf(message),
          repliedUser: false,
        });
        const now = Date.now();
        const { fingerprint, image } = message;
        this.posted.push({ id, fingerprint, editedAtMs: now, image: image ? { key: image.key, uploadedAtMs: now } : null });
      }
      log(`Posted ${messages.length} status messages in <#${channelId}>`);
    } catch (err) {
      log(`Failed to post a status message in <#${channelId}>, trying again later: ${errorText(err)}`);
    } finally {
      this.posting = false;
    }
  }
}
