import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { CopilotBridgeConfig } from "../core/config.js";
import type { MessageSummary } from "../discord/rest-client.js";
import { getBannerContentType, isVideoBannerFilename, type CopilotBridgeDiscordClient } from "./helpers.js";
import type { BridgeStore, PersistedBannerVideoRef } from "./store.js";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface BannersDeps {
  readonly config: CopilotBridgeConfig;
  readonly client: CopilotBridgeDiscordClient;
  readonly store: BridgeStore;
  log(message: string): void;
}

/** The banner at the top of nuked channels and new threads. */
export class Banners {
  /** Where each channel's banner video was posted. */
  private readonly videos: Map<string, PersistedBannerVideoRef>;

  constructor(private readonly deps: BannersDeps) {
    this.videos = new Map(deps.config.enabled ? Object.entries(deps.store.loadBannerVideoRefs()) : []);
  }

  /** What is configured to be posted at the top of channels and threads. */
  assets(): {
    filePaths: string[];
    filenames: string[];
    text: string;
  } {
    const filePaths =
      this.deps.config.nukeBannerFilePaths && this.deps.config.nukeBannerFilePaths.length > 0
        ? this.deps.config.nukeBannerFilePaths
        : this.deps.config.nukeBannerFilePath
          ? [this.deps.config.nukeBannerFilePath]
          : [];
    const filenames = filePaths.map((p) => path.basename(p).toLowerCase());
    const bannerTextFilePath = this.deps.config.nukeBannerTextFilePath;
    let text = "";
    if (bannerTextFilePath) {
      try {
        if (existsSync(bannerTextFilePath)) {
          text = readFileSync(bannerTextFilePath, "utf8").trimEnd();
        } else {
          this.deps.log(`!nuke banner text file not found: ${bannerTextFilePath}`);
        }
      } catch (err) {
        this.deps.log(`Failed to read !nuke banner text file: ${errorText(err)}`);
      }
    }
    return { filePaths, filenames, text };
  }

  private saveVideos(): void {
    const payload: Record<string, PersistedBannerVideoRef> = {};
    for (const [channelId, ref] of this.videos.entries()) {
      payload[channelId] = ref;
    }
    this.deps.store.persistBannerVideoRefs(payload);
  }

  private rememberVideo(channelId: string, messageId: string, filename: string): void {
    this.videos.set(channelId, {
      channel_id: channelId,
      message_id: messageId,
      filename,
      updated_at: new Date().toISOString(),
    });
    this.saveVideos();
  }

  forget(channelId: string): void {
    if (this.videos.delete(channelId)) {
      this.saveVideos();
    }
  }

  /** Threads forward the video from their channel, so it isn't uploaded again. */
  async post(
    channelId: string,
    options: { mode: "upload" | "thread-forward"; parentChannelId?: string },
  ): Promise<{
    bannerMessageIds: Set<string>;
    firstBannerMessageId: string | null;
    lastBannerMessageId: string | null;
  }> {
    const bannerMessageIds = new Set<string>();
    let firstBannerMessageId: string | null = null;
    let lastBannerMessageId: string | null = null;

    const recordPosted = (msg: MessageSummary | undefined) => {
      if (!msg?.id) return;
      bannerMessageIds.add(msg.id);
      if (!firstBannerMessageId) {
        firstBannerMessageId = msg.id;
      }
      lastBannerMessageId = msg.id;
    };

    const { filePaths, text } = this.assets();
    if (filePaths.length === 0 && text.length === 0) {
      return { bannerMessageIds, firstBannerMessageId, lastBannerMessageId };
    }

    try {
      for (const bannerFilePath of filePaths) {
        const filename = path.basename(bannerFilePath);
        const isVideo = isVideoBannerFilename(filename);

        if (
          options.mode === "thread-forward" &&
          isVideo &&
          options.parentChannelId &&
          this.deps.client.forwardMessage
        ) {
          const videoRef = this.videos.get(options.parentChannelId);
          if (videoRef && videoRef.filename.toLowerCase() === filename.toLowerCase()) {
            try {
              const sent = await this.deps.client.forwardMessage(
                channelId,
                videoRef.channel_id,
                videoRef.message_id,
                { silent: true },
              );
              recordPosted(sent);
              continue;
            } catch (err) {
              this.deps.log(`Failed to forward banner video (${videoRef.channel_id}/${videoRef.message_id}) into ${channelId}: ${errorText(err)}`);
              this.forget(options.parentChannelId);
            }
          }
        }

        if (!existsSync(bannerFilePath)) {
          this.deps.log(`!nuke banner file not found: ${bannerFilePath}`);
          continue;
        }
        const data = readFileSync(bannerFilePath);
        const contentType = getBannerContentType(filename);
        const sent = await this.deps.client.sendMessage(channelId, "", {
          silent: true,
          files: [{ filename, data, contentType }],
        });
        recordPosted(sent);
        if (options.mode === "upload" && isVideo && sent?.id) {
          this.rememberVideo(channelId, sent.id, filename);
        }
      }

      if (text.length > 0) {
        const sent = await this.deps.client.sendMessage(channelId, text, { silent: true });
        recordPosted(sent);
      }
    } catch (err) {
      this.deps.log(`Failed to post banner to ${channelId}: ${errorText(err)}`);
    }

    return { bannerMessageIds, firstBannerMessageId, lastBannerMessageId };
  }
}
