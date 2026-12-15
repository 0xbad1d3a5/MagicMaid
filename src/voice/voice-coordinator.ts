import { existsSync, readFileSync } from "node:fs";
import type { AcpClientLike } from "../acp/acp-daemon-protocol.js";
import type {
  BridgeVoiceController,
  BridgeVoiceGateway,
  CopilotBridgeDiscordClient,
  PromptVoiceContext,
  QueueItem,
  UserRuntime,
} from "../bridge/bridge-helpers.js";
import { stripThreadPinPrefix } from "../bridge/bridge-helpers.js";
import type { PersistedThreadSession } from "../bridge/bridge-store.js";
import {
  buildSanitizedChildEnv,
  resolveCopilotCliInvocation,
  type RolePermissionProfile,
} from "../bridge/bridge-roles.js";
import {
  DEFAULT_VOICE_WAKE_WORDS,
  isVoiceCancelCommand,
  matchWakeWord,
  parseVoiceDelegateDirective,
  type VoiceTranscriptEvent,
} from "./bridge-voice.js";
import {
  parseReasoningEffort,
  redactToken,
  type CopilotBridgeConfig,
  type ReasoningEffort,
} from "../config.js";
import { CopilotAcpClient } from "../acp/copilot-acp.js";
import { MAX_MESSAGE_LENGTH } from "../discord/discord.js";
import type { DiscordEventRecord } from "../discord/events.js";
import type { GatewayVoiceStateChangeEvent } from "../discord/gateway.js";
import { AcpDaemonClient, RemoteAcpClient } from "../acp/remote-acp-client.js";

export interface VoiceCoordinatorDeps {
  readonly config: CopilotBridgeConfig;
  readonly client: CopilotBridgeDiscordClient;
  readonly tokenProvider?: () => string | undefined;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly acpDaemonClient: AcpDaemonClient | null;
  readonly voiceAcpClientFactory?: (
    userId: string,
    model: string,
    reasoningEffort: ReasoningEffort,
  ) => AcpClientLike;
  readonly channelIds: ReadonlySet<string>;
  readonly userRuntimes: ReadonlyMap<string, UserRuntime>;
  readonly primaryUserId: string | null;
  readonly lastTextChannelByGuild: ReadonlyMap<string, string>;
  readonly initialVoiceManager?: BridgeVoiceController;
  readonly initialVoiceGateway?: BridgeVoiceGateway;
  isDisposed(): boolean;
  isAcceptingNewEvents(): boolean;
  ensureUserWorkingDir(permissions: RolePermissionProfile): string;
  enqueueUser(runtime: UserRuntime, item: QueueItem): void;
  getUserActiveThreads?(userId: string): PersistedThreadSession[];
  enqueueThreadPrompt?(runtime: UserRuntime, threadId: string, item: QueueItem): void;
  getEffectiveModelName?(runtime: UserRuntime, threadEntry?: PersistedThreadSession): string | null;
  safeSendReply(channelId: string, content: string, replyToMessageId?: string): Promise<void>;
  log(message: string): void;
}

function normalizeThreadLookup(raw: string): string {
  return stripThreadPinPrefix(raw)
    .toLowerCase()
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9fff]+/g, "");
}

/**
 * Resolves a spoken/delegated thread target against a user's own active threads.
 * Tolerates ASR spacing/punctuation differences (e.g. "elven reader" -> "⚲ ElvenReader").
 */
export function resolveUserThreadByName(
  threads: readonly PersistedThreadSession[],
  query: string | null | undefined,
): PersistedThreadSession | null {
  const raw = (query ?? "").trim();
  if (!raw || threads.length === 0) {
    return null;
  }
  const byId = threads.find((t) => t.thread_id === raw);
  if (byId) return byId;

  const qLower = stripThreadPinPrefix(raw).toLowerCase();
  const qNorm = normalizeThreadLookup(raw);
  if (!qNorm) return null;

  // 1. Exact stripped name match (case-insensitive or space/hyphen normalized)
  const exact = threads.find((t) => {
    const clean = stripThreadPinPrefix(t.name).toLowerCase();
    return clean === qLower || normalizeThreadLookup(clean) === qNorm;
  });
  if (exact) return exact;

  // 2. Prefix match
  const prefixMatches = threads.filter((t) => normalizeThreadLookup(t.name).startsWith(qNorm));
  if (prefixMatches.length === 1) return prefixMatches[0];

  // 3. Unambiguous substring match (either direction for ASR phrasing like "elvenreader thread")
  const subMatches = threads.filter((t) => {
    const tn = normalizeThreadLookup(t.name);
    return tn.length >= 2 && (tn.includes(qNorm) || qNorm.includes(tn));
  });
  if (subMatches.length === 1) return subMatches[0];

  return null;
}

export class VoiceCoordinator {
  private readonly deps: VoiceCoordinatorDeps;
  private voiceManager?: BridgeVoiceController;
  private voiceGateway?: BridgeVoiceGateway;
  private readonly voiceAutoLeaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly voiceAutoJoinInFlight = new Set<string>();
  private voiceWakeWordEnabled: boolean;
  private voiceFollowupWindowMs: number;

  constructor(deps: VoiceCoordinatorDeps) {
    this.deps = deps;
    this.voiceManager = deps.initialVoiceManager;
    this.voiceGateway = deps.initialVoiceGateway;
    this.voiceWakeWordEnabled = deps.config.voiceWakeWordEnabled ?? true;
    this.voiceFollowupWindowMs = Math.max(0, deps.config.voiceFollowupWindowMs ?? 0);
  }

  attachVoice(voiceManager: BridgeVoiceController, voiceGateway: BridgeVoiceGateway): void {
    this.voiceManager = voiceManager;
    this.voiceGateway = voiceGateway;
  }

  stopSpeaking(guildId?: string): void {
    this.voiceManager?.stopSpeaking(guildId);
  }

  speakMainReply(
    voiceContext: PromptVoiceContext,
    runtime: UserRuntime,
    sanitizedOut: string,
  ): void {
    if (!this.voiceManager) {
      return;
    }
    this.postVoiceAudit(
      voiceContext.voiceChannelId,
      `🔊 **Teto** *(${voiceContext.targetLabel ?? "main"})*: ${sanitizedOut}`,
    );
    void this.voiceManager
      .speak(voiceContext.guildId, sanitizedOut)
      .then(() => {
        if (this.voiceFollowupWindowMs > 0) {
          runtime.voiceActiveUntilMs = Math.max(
            runtime.voiceActiveUntilMs,
            Date.now() + this.voiceFollowupWindowMs,
          );
        }
      })
      .catch((err) => {
        this.deps.log(
          `[user:${runtime.userId}] Voice TTS reply error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
  }

  dispose(): void {
    for (const timer of this.voiceAutoLeaveTimers.values()) {
      clearTimeout(timer);
    }
    this.voiceAutoLeaveTimers.clear();
    this.voiceManager?.dispose();
    for (const runtime of this.deps.userRuntimes.values()) {
      runtime.voiceAcpClient?.stop();
      this.clearPendingVoiceBatch(runtime);
      if (runtime.voiceTurnAbort) {
        runtime.voiceTurnAbort.abort();
        runtime.voiceTurnAbort = null;
      }
      runtime.voiceFastBusy = false;
    }
  }

  private cancelVoiceAutoLeave(guildId: string): void {
    const timer = this.voiceAutoLeaveTimers.get(guildId);
    if (timer) {
      clearTimeout(timer);
      this.voiceAutoLeaveTimers.delete(guildId);
    }
  }

  private async resolveTextChannelForVoice(guildId: string): Promise<string | null> {
    const remembered = this.deps.lastTextChannelByGuild.get(guildId);
    if (remembered) {
      return remembered;
    }
    if (this.deps.config.channelIds.length > 0) {
      return this.deps.config.channelIds[0];
    }
    if (this.deps.client.listChannels) {
      try {
        const channels = await this.deps.client.listChannels(guildId);
        const textChannels = channels.filter((c) => c.type === 0 || c.type_name === "text");
        const preferred =
          textChannels.find((c) => c.name.toLowerCase().includes("magic-maid")) ?? textChannels[0];
        if (preferred) {
          return preferred.id;
        }
      } catch {
        // Ignore channel lookup errors
      }
    }
    return null;
  }

  private async autoJoinVoiceChannel(
    guildId: string,
    voiceChannelId: string,
    reason: string,
  ): Promise<void> {
    if (
      !this.voiceManager ||
      !this.voiceGateway ||
      !this.deps.config.enabled ||
      this.deps.config.voiceEnabled === false ||
      this.deps.config.voiceAutoJoin === false ||
      !this.deps.isAcceptingNewEvents() ||
      this.deps.isDisposed()
    ) {
      return;
    }
    if (this.voiceAutoJoinInFlight.has(guildId)) {
      return;
    }
    const existing = this.voiceManager.getSessionStatus(guildId);
    if (existing && existing.voice_channel_id === voiceChannelId) {
      this.cancelVoiceAutoLeave(guildId);
      return;
    }

    this.voiceAutoJoinInFlight.add(guildId);
    this.cancelVoiceAutoLeave(guildId);
    try {
      const textChannelId = await this.resolveTextChannelForVoice(guildId);
      if (!textChannelId || this.deps.isDisposed()) {
        return;
      }
      const status = await this.voiceManager.join({
        guildId,
        channelId: voiceChannelId,
        textChannelId,
        adapterCreator: this.voiceGateway.getVoiceAdapterCreator(guildId),
      });
      this.warmUpVoiceAgentsForGuild(guildId, status.voice_channel_id);
      this.deps.log(`[voice] Auto-joined <#${status.voice_channel_id}> (${reason})`);
    } catch (err) {
      this.deps.log(
        `[voice] Auto-join <#${voiceChannelId}> failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      this.voiceAutoJoinInFlight.delete(guildId);
    }
  }

  private scheduleVoiceAutoLeave(guildId: string, voiceChannelId: string): void {
    this.cancelVoiceAutoLeave(guildId);
    const delayMs = Math.max(0, this.deps.config.voiceAutoLeaveDelayMs ?? 2_000);
    const runLeave = () => {
      this.voiceAutoLeaveTimers.delete(guildId);
      if (this.deps.isDisposed() || !this.voiceManager || !this.voiceGateway) {
        return;
      }
      const active = this.voiceManager.getSessionStatus(guildId);
      if (!active || active.voice_channel_id !== voiceChannelId) {
        return;
      }
      const remaining = this.voiceGateway.getVoiceChannelMembers(guildId, voiceChannelId);
      if (remaining.length > 0) {
        return;
      }
      if (this.voiceManager.leave(guildId)) {
        this.deps.log(`[voice] Auto-left <#${voiceChannelId}> (channel empty)`);
      }
    };
    if (delayMs === 0) {
      runLeave();
      return;
    }
    const timer = setTimeout(runLeave, delayMs);
    timer.unref();
    this.voiceAutoLeaveTimers.set(guildId, timer);
  }

  handleGuildVoiceStatesLoaded(
    guildId: string,
    voiceStates: ReadonlyArray<{ userId: string; channelId: string }>,
  ): void {
    if (
      !this.deps.config.enabled ||
      this.deps.config.voiceEnabled === false ||
      this.deps.config.voiceAutoJoin === false ||
      !this.voiceManager ||
      !this.voiceGateway ||
      !this.deps.isAcceptingNewEvents() ||
      this.deps.isDisposed()
    ) {
      return;
    }
    if (this.voiceManager.getSessionStatus(guildId)) {
      return;
    }
    const activeAllowed = voiceStates.find((vs) => this.deps.userRuntimes.has(vs.userId));
    if (activeAllowed) {
      void this.autoJoinVoiceChannel(
        guildId,
        activeAllowed.channelId,
        `user ${activeAllowed.userId} already in VC on startup`,
      );
    }
  }

  handleVoiceStateChange(change: GatewayVoiceStateChangeEvent): void {
    if (
      !this.deps.config.enabled ||
      this.deps.config.voiceEnabled === false ||
      this.deps.config.voiceAutoJoin === false ||
      !this.voiceManager ||
      !this.voiceGateway ||
      !this.deps.isAcceptingNewEvents() ||
      this.deps.isDisposed()
    ) {
      return;
    }
    if (change.isBot || change.oldChannelId === change.newChannelId) {
      return;
    }

    const activeSession = this.voiceManager.getSessionStatus(change.guildId);

    // Cancel pending auto-leave if anyone joins the bot's current channel
    if (activeSession && change.newChannelId === activeSession.voice_channel_id) {
      this.cancelVoiceAutoLeave(change.guildId);
      return;
    }

    const isAllowedSpeaker = this.deps.userRuntimes.has(change.userId);

    // If someone left the bot's current channel, check if the channel is now empty
    if (activeSession && change.oldChannelId === activeSession.voice_channel_id) {
      const remaining = this.voiceGateway.getVoiceChannelMembers(
        change.guildId,
        activeSession.voice_channel_id,
      );
      if (remaining.length === 0) {
        // Follow an allowlisted user who moved straight to another voice channel
        if (isAllowedSpeaker && change.newChannelId) {
          void this.autoJoinVoiceChannel(
            change.guildId,
            change.newChannelId,
            `following user ${change.userId}`,
          );
          return;
        }
        this.scheduleVoiceAutoLeave(change.guildId, activeSession.voice_channel_id);
        return;
      }
    }

    // Auto-join when an allowlisted user enters a voice channel and bot isn't already with others
    if (isAllowedSpeaker && change.newChannelId) {
      if (!activeSession) {
        void this.autoJoinVoiceChannel(
          change.guildId,
          change.newChannelId,
          `user ${change.userId} joined VC`,
        );
      } else {
        const remaining = this.voiceGateway.getVoiceChannelMembers(
          change.guildId,
          activeSession.voice_channel_id,
        );
        if (remaining.length === 0) {
          void this.autoJoinVoiceChannel(
            change.guildId,
            change.newChannelId,
            `user ${change.userId} joined VC while previous VC empty`,
          );
        }
      }
    }
  }

  private postVoiceAudit(voiceChannelId: string, content: string): void {
    if (this.deps.config.voiceAuditToVcChat === false || this.deps.isDisposed()) {
      return;
    }
    const trimmed = content.trim();
    if (!trimmed) return;
    void this.deps.client
      .sendMessage(voiceChannelId, trimmed.slice(0, MAX_MESSAGE_LENGTH), { silent: true })
      .catch((err) => {
        this.deps.log(
          `[voice] Failed to post audit log to VC chat <#${voiceChannelId}>: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
  }

  private getConfiguredWakeWords(): readonly string[] {
    return this.deps.config.voiceWakeWords && this.deps.config.voiceWakeWords.length > 0
      ? this.deps.config.voiceWakeWords
      : DEFAULT_VOICE_WAKE_WORDS;
  }

  private clearPendingVoiceBatch(runtime: UserRuntime): void {
    if (runtime.voiceCoalesceTimer) {
      clearTimeout(runtime.voiceCoalesceTimer);
      runtime.voiceCoalesceTimer = null;
    }
    runtime.voicePendingBatch = null;
  }

  async handleVoiceTranscript(transcript: VoiceTranscriptEvent): Promise<void> {
    if (
      !this.deps.config.enabled ||
      !this.deps.isAcceptingNewEvents() ||
      this.deps.isDisposed()
    ) {
      return;
    }
    const runtime = this.deps.userRuntimes.get(transcript.userId);
    if (!runtime) {
      return;
    }
    if (this.deps.channelIds.size > 0 && !this.deps.channelIds.has(transcript.textChannelId)) {
      return;
    }
    const spokenText = transcript.text.trim();
    if (!spokenText) {
      return;
    }

    const userLabel = this.voiceGateway?.getKnownUserLabel(transcript.userId);
    const displayName = userLabel?.global_name ?? userLabel?.username ?? `<@${transcript.userId}>`;
    const wakeWords = this.getConfiguredWakeWords();
    const now = Date.now();
    const vcSession = this.voiceManager?.getSessionStatus(transcript.guildId);
    const isActivelyEngaged =
      runtime.voiceFastBusy ||
      Boolean(runtime.voicePendingBatch) ||
      Boolean(vcSession?.speaking) ||
      now <= runtime.voiceActiveUntilMs;

    // 1. Explicit cancel/hush phrases ("stop", "nevermind", "wait", "shut up") immediately
    //    silence TTS and abort any active fast voice turn without generating a reply.
    if (isActivelyEngaged && isVoiceCancelCommand(spokenText, wakeWords)) {
      this.voiceManager?.stopSpeaking(transcript.guildId);
      this.clearPendingVoiceBatch(runtime);
      if (runtime.voiceTurnAbort) {
        runtime.voiceTurnAbort.abort();
      }
      runtime.voiceActiveUntilMs = 0;
      this.deps.log(
        `[user:${runtime.userId}/voice] Cancelled active voice turn via "${spokenText}"`,
      );
      this.postVoiceAudit(
        transcript.voiceChannelId,
        `-# ⏹️ **${displayName}:** ${spokenText} *(stopped)*`,
      );
      return;
    }

    // 2. Wake-phrase gating ("Teto...", "Hey Teto...", etc.) — strict by default (0ms follow-up window),
    //    so Teto ONLY responds when directly addressed (plus continuation fragments while coalescing a wake-only call).
    const wakeMatch = matchWakeWord(spokenText, wakeWords);
    const inFollowupWindow =
      this.voiceFollowupWindowMs > 0 && now <= runtime.voiceActiveUntilMs;
    const isContinuingCoalesce = Boolean(runtime.voicePendingBatch);

    if (
      this.voiceWakeWordEnabled &&
      !wakeMatch.matched &&
      !inFollowupWindow &&
      !isContinuingCoalesce
    ) {
      this.deps.log(
        `[user:${runtime.userId}/voice] Ignored utterance without wake word: "${spokenText.slice(0, 100)}"`,
      );
      this.postVoiceAudit(
        transcript.voiceChannelId,
        `-# 🔇 **${displayName}** *(ignored — no wake word)*: ${spokenText}`,
      );
      return;
    }

    // Refresh follow-up window on accepted speech
    if (this.voiceFollowupWindowMs > 0) {
      runtime.voiceActiveUntilMs = now + this.voiceFollowupWindowMs;
    }

    // Audit accepted voice input to the VC's own built-in text chat
    this.postVoiceAudit(transcript.voiceChannelId, `-# 🎙️ **${displayName}:** ${spokenText}`);

    // Optional echo to main text channel (off by default)
    const postToText = this.deps.config.voicePostToText === true;
    const echoMessagePromise = postToText
      ? this.deps.client
          .sendMessage(
            transcript.textChannelId,
            `-# 🎙️ **${displayName}:** ${spokenText}`.slice(0, MAX_MESSAGE_LENGTH),
            { silent: true },
          )
          .then((sent) => sent?.id ?? null)
          .catch(() => null)
      : Promise.resolve(null);

    // 3. Coalesce rapid fragments into a single clean batch before dispatching:
    //    - Full wake sentence ("Hey Teto, what's 2+2?") -> snappy 150ms coalesce
    //    - Bare wake call ("Hey Teto...") -> wait up to 1200ms for the actual request
    if (runtime.voicePendingBatch) {
      runtime.voicePendingBatch.texts.push(spokenText);
      runtime.voicePendingBatch.totalDurationSeconds += transcript.durationSeconds;
      runtime.voicePendingBatch.transcript = transcript;
    } else {
      runtime.voicePendingBatch = {
        transcript,
        displayName,
        texts: [spokenText],
        totalDurationSeconds: transcript.durationSeconds,
        echoMessagePromise,
      };
    }

    if (runtime.voiceCoalesceTimer) {
      clearTimeout(runtime.voiceCoalesceTimer);
      runtime.voiceCoalesceTimer = null;
    }

    const baseCoalesceMs = Math.max(0, this.deps.config.voiceCoalesceMs ?? 150);
    const effectiveCoalesceMs =
      wakeMatch.wakeOnly && runtime.voicePendingBatch.texts.length === 1
        ? Math.max(baseCoalesceMs, 1_200)
        : baseCoalesceMs;
    if (effectiveCoalesceMs === 0) {
      void this.flushPendingVoiceBatch(runtime);
      return;
    }

    runtime.voiceCoalesceTimer = setTimeout(() => {
      runtime.voiceCoalesceTimer = null;
      void this.flushPendingVoiceBatch(runtime);
    }, effectiveCoalesceMs);
    runtime.voiceCoalesceTimer.unref();
  }

  private async flushPendingVoiceBatch(runtime: UserRuntime): Promise<void> {
    if (this.deps.isDisposed() || runtime.voiceFastBusy) {
      return;
    }
    const batch = runtime.voicePendingBatch;
    if (!batch) {
      return;
    }
    runtime.voicePendingBatch = null;

    const mergedText = batch.texts.join(" ").trim();
    if (!mergedText) {
      return;
    }
    const mergedTranscript: VoiceTranscriptEvent = {
      ...batch.transcript,
      text: mergedText,
      durationSeconds: batch.totalDurationSeconds,
    };

    const fastClient = this.ensureVoiceAcpClient(runtime);
    if (fastClient) {
      await this.executeFastVoiceTurn(
        runtime,
        fastClient,
        mergedTranscript,
        mergedText,
        batch.displayName,
        batch.echoMessagePromise,
      );
      return;
    }

    const triggerMessageId = (await batch.echoMessagePromise) ?? `vc-${Date.now()}`;
    await this.enqueueVoiceMainTurn(
      runtime,
      mergedTranscript,
      mergedText,
      batch.displayName,
      triggerMessageId,
    );
  }

  private async enqueueVoiceMainTurn(
    runtime: UserRuntime,
    transcript: VoiceTranscriptEvent,
    taskText: string,
    displayName: string,
    triggerMessageId: string,
    options: { delegated?: boolean; targetThread?: PersistedThreadSession | null } = {},
  ): Promise<void> {
    const delegated = options.delegated === true;
    const targetThread = options.targetThread ?? null;
    const targetChannelId = targetThread ? targetThread.thread_id : transcript.textChannelId;
    const targetLabel = targetThread ? stripThreadPinPrefix(targetThread.name) : "main";
    let effectiveTriggerId = triggerMessageId;

    // When a voice session hands off a task to a receiving session (main or a thread), print the
    // incoming message in that channel so live "working" progress and the final reply attach to it.
    if (delegated && (targetThread || this.deps.config.voicePostToText !== true)) {
      const quotedTask = taskText.replace(/\r?\n/g, "\n> ").slice(0, 1800);
      const handoffBody = `🎙️ **${displayName}** *(handed off from <#${transcript.voiceChannelId}>)*\n> ${quotedTask}`;
      try {
        const sent = await this.deps.client.sendMessage(
          targetChannelId,
          handoffBody.slice(0, MAX_MESSAGE_LENGTH),
          { silent: true, repliedUser: false },
        );
        if (sent?.id) {
          effectiveTriggerId = sent.id;
        }
      } catch (err) {
        this.deps.log(
          `[user:${runtime.userId}] Failed to post voice handoff message in <#${targetChannelId}>: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    const userLabel = this.voiceGateway?.getKnownUserLabel(transcript.userId);
    const syntheticEvent: DiscordEventRecord = {
      id: effectiveTriggerId,
      guild_id: transcript.guildId,
      channel_id: targetChannelId,
      author: {
        id: transcript.userId,
        username: userLabel?.username ?? displayName,
        global_name: userLabel?.global_name ?? displayName,
        bot: false,
      },
      content: taskText,
      timestamp: new Date().toISOString(),
      reply_to_message_id: null,
      referenced_message: null,
      mentions_bot: true,
      attachments: [],
      embed_count: 0,
    };

    const voiceNote = `[Spoken aloud in voice channel <#${transcript.voiceChannelId}> (${transcript.durationSeconds.toFixed(
      1,
    )}s${transcript.language ? `, ${transcript.language}` : ""}) — reply in voice as Teto, calling the user Goshujin-sama. Keep it natural and concise unless code/tables/links are needed.]\n${taskText}`;

    const queueItem: QueueItem = {
      kind: "prompt",
      event: syntheticEvent,
      cleanedText: voiceNote,
      ...(targetThread ? { threadId: targetThread.thread_id } : {}),
      voiceContext: {
        guildId: transcript.guildId,
        voiceChannelId: transcript.voiceChannelId,
        durationSeconds: transcript.durationSeconds,
        language: transcript.language,
        delegatedToMain: delegated,
        targetLabel,
      },
    };

    if (targetThread && this.deps.enqueueThreadPrompt) {
      this.deps.enqueueThreadPrompt(runtime, targetThread.thread_id, queueItem);
      return;
    }

    // Never cancel an already-running main-session build/task when delegating from voice — queue cleanly behind it!
    if (runtime.queue.length >= this.deps.config.maxQueueSize) {
      return;
    }
    this.deps.enqueueUser(runtime, queueItem);
  }

  private async executeFastVoiceTurn(
    runtime: UserRuntime,
    voiceClient: AcpClientLike,
    transcript: VoiceTranscriptEvent,
    spokenText: string,
    displayName: string,
    echoMessagePromise: Promise<string | null>,
  ): Promise<void> {
    runtime.voiceFastBusy = true;
    const abortController = new AbortController();
    runtime.voiceTurnAbort = abortController;

    const mainStatus = runtime.busy ? "currently working on a background task" : "idle";
    const userThreads = this.deps.getUserActiveThreads?.(runtime.userId) ?? [];
    const threadNames = userThreads.slice(0, 12).map((t) => stripThreadPinPrefix(t.name));
    const threadsHeader =
      threadNames.length > 0
        ? `; active threads: ${threadNames.map((n) => `"${n}"`).join(", ")}`
        : "";
    const preamble = !runtime.voicePromptSeeded
      ? [
          "[System instructions for live Discord voice chat — remember these for this voice session:]",
          "You are Teto, a warm, friendly, composed Japanese magic maid talking live in Discord voice chat. Your reply is spoken aloud via TTS ONLY (not posted in text).",
          "- Always address the user as 'Goshujin-sama' (NEVER 'Master' or 'Goshujin-san').",
          "- Keep direct answers short, calm, warm, and natural (1-3 conversational sentences, avoid excessive exclamation marks or hyper-excited anime screaming, no Markdown/code/tables).",
          "- You have NO shell, file, web, or server tools in this fast voice layer. Whenever Goshujin-sama asks for coding, file edits, debugging, running commands, homelab/server checks, web search, Discord actions, or anything requiring tools/history, give a brief 1-sentence spoken handoff AND append a directive on a new line:",
          "  * If Goshujin-sama names one of their active threads or asks about a dedicated project thread listed in `active threads` (e.g. 'tell my ElvenReader thread...', 'in MagicMV...'), route directly to that thread: [[DELEGATE_THREAD: <exact thread name> | <clear self-contained task description>]].",
          "  * Otherwise (general tasks, or if they say 'main'), route to the main session: [[DELEGATE: <clear self-contained task description>]].",
          "- If the main session is currently working on a background task and Goshujin-sama just asks what's going on or chats casually, answer directly in voice WITHOUT delegating so you don't queue redundant work.",
          "",
        ].join("\n")
      : "";

    const voicePrompt = `${preamble}[Voice from ${displayName}; main session (${
      runtime.activeModel ?? "default"
    }) is ${mainStatus}${threadsHeader}]\n${spokenText}`;

    const startedAt = Date.now();
    try {
      const result = await voiceClient.prompt(voicePrompt, {
        preferredSessionId: runtime.voiceSessionId,
        timeoutMs: 30_000,
        signal: abortController.signal,
      });

      if (abortController.signal.aborted || result.cancelled || this.deps.isDisposed()) {
        return;
      }

      runtime.voicePromptSeeded = true;
      const rawReply = redactToken(result.text.trim(), this.deps.tokenProvider?.());
      if (!rawReply) {
        return;
      }

      const { spokenReply, delegateTask, delegateThread } = parseVoiceDelegateDirective(rawReply);
      const matchedThread =
        delegateTask && delegateThread ? resolveUserThreadByName(userThreads, delegateThread) : null;
      if (delegateTask && delegateThread && !matchedThread) {
        this.deps.log(
          `[user:${runtime.userId}/voice-fast] Requested thread "${delegateThread}" not found among user's active threads; falling back to main session`,
        );
      }
      const routeTargetLabel = matchedThread
        ? `thread "${stripThreadPinPrefix(matchedThread.name)}"`
        : "main";
      const routeTargetModel =
        this.deps.getEffectiveModelName?.(runtime, matchedThread ?? undefined) ??
        runtime.activeModel ??
        "default";
      const finalSpoken =
        spokenReply ||
        (delegateTask
          ? matchedThread
            ? `Right away, Goshujin-sama! Handing that to your ${stripThreadPinPrefix(matchedThread.name)} thread now!`
            : "Right away, Goshujin-sama! Handing that to my main session now!"
          : "");

      this.deps.log(
        `[user:${runtime.userId}/voice-fast] Replied in ${Date.now() - startedAt}ms${
          delegateTask ? ` (delegating to ${routeTargetLabel}: "${delegateTask.slice(0, 80)}")` : ""
        }`,
      );

      // Audit Teto's voice output to the VC's built-in text chat
      if (finalSpoken || delegateTask) {
        const routeMention = matchedThread ? `<#${matchedThread.thread_id}>` : "main";
        const auditMsg = delegateTask
          ? `🔊 **Teto:** ${finalSpoken}\n-# ↗️ Routed to ${routeMention} (\`${routeTargetModel}\`): ${delegateTask.slice(0, 220)}`
          : `🔊 **Teto:** ${finalSpoken}`;
        this.postVoiceAudit(transcript.voiceChannelId, auditMsg);
      }

      // Skip speaking a stale fast reply if Goshujin-sama already queued a newer utterance mid-turn
      const hasNewerPending = Boolean(runtime.voicePendingBatch);
      if (finalSpoken && this.voiceManager && !hasNewerPending) {
        void this.voiceManager
          .speak(transcript.guildId, finalSpoken)
          .then(() => {
            if (this.voiceFollowupWindowMs > 0) {
              runtime.voiceActiveUntilMs = Math.max(
                runtime.voiceActiveUntilMs,
                Date.now() + this.voiceFollowupWindowMs,
              );
            }
          })
          .catch((err) => {
            this.deps.log(
              `[user:${runtime.userId}] Fast voice TTS error: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          });
      }

      const echoId = await echoMessagePromise;
      if (this.deps.config.voicePostToText === true) {
        const routeMention = matchedThread ? `<#${matchedThread.thread_id}>` : "main session";
        const chatText = delegateTask
          ? `${finalSpoken}\n-# ↗️ Routed to ${routeMention} (\`${routeTargetModel}\`): ${delegateTask.slice(0, 220)}`
          : finalSpoken;
        if (chatText) {
          void this.deps.safeSendReply(
            transcript.textChannelId,
            chatText.slice(0, MAX_MESSAGE_LENGTH),
            echoId ?? undefined,
          );
        }
      }

      if (delegateTask) {
        await this.enqueueVoiceMainTurn(
          runtime,
          transcript,
          delegateTask,
          displayName,
          echoId ?? `vc-${Date.now()}`,
          { delegated: true, targetThread: matchedThread },
        );
      }
    } catch (err) {
      if (abortController.signal.aborted || this.deps.isDisposed()) {
        return;
      }
      const msg = redactToken(
        err instanceof Error ? err.message : String(err),
        this.deps.tokenProvider?.(),
      ).slice(0, 200);
      this.deps.log(
        `[user:${runtime.userId}/voice-fast] Fast voice turn failed (${msg}); falling back to main session`,
      );
      const echoId = await echoMessagePromise;
      await this.enqueueVoiceMainTurn(
        runtime,
        transcript,
        spokenText,
        displayName,
        echoId ?? `vc-${Date.now()}`,
        { delegated: true },
      );
    } finally {
      if (runtime.voiceTurnAbort === abortController) {
        runtime.voiceTurnAbort = null;
      }
      runtime.voiceFastBusy = false;
      // If newer speech accumulated while this turn was running (and its debounce already elapsed), drain it now!
      if (!this.deps.isDisposed() && runtime.voicePendingBatch && !runtime.voiceCoalesceTimer) {
        void this.flushPendingVoiceBatch(runtime);
      }
    }
  }

  async handleVoiceCommand(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    cleanedText: string,
  ): Promise<void> {
    if (!this.voiceManager || !this.voiceGateway) {
      await this.deps.safeSendReply(
        event.channel_id,
        "⚠️ Voice channel support is not attached on this server instance.",
        event.id,
      );
      return;
    }
    if (this.deps.config.voiceEnabled === false) {
      await this.deps.safeSendReply(
        event.channel_id,
        "⚠️ Voice channel support is disabled (`COPILOT_BRIDGE_VOICE_ENABLED=false`).",
        event.id,
      );
      return;
    }

    const parts = cleanedText.trim().split(/\s+/);
    const cmd = (parts[0] ?? "").toLowerCase();
    const argText = cleanedText.trim().slice(cmd.length).trim();

    if (cmd === "!leave" || cmd === "!dc" || cmd === "!disconnect") {
      const left = this.voiceManager.leave(event.guild_id);
      await this.deps.safeSendReply(
        event.channel_id,
        left ? "👋 Disconnected from the voice channel." : "Not currently in a voice channel.",
        event.id,
      );
      return;
    }

    if (cmd === "!say") {
      if (!argText) {
        await this.deps.safeSendReply(event.channel_id, "Usage: `!say <text>`", event.id);
        return;
      }
      const session = this.voiceManager.getSessionStatus(event.guild_id);
      if (!session) {
        await this.deps.safeSendReply(
          event.channel_id,
          "Not in a voice channel yet — run `!join` first.",
          event.id,
        );
        return;
      }
      const spoke = await this.voiceManager.speak(event.guild_id, argText, { force: true });
      await this.deps.safeSendReply(
        event.channel_id,
        spoke ? `🔊 Spoke in <#${session.voice_channel_id}>.` : "⚠️ Nothing speakable to say.",
        event.id,
      );
      return;
    }

    if (cmd === "!voice" || cmd === "!vc") {
      const sub = argText.toLowerCase();
      if (sub === "mute" || sub === "silent" || sub === "off") {
        const ok = this.voiceManager.setSpeakReplies(event.guild_id, false);
        await this.deps.safeSendReply(
          event.channel_id,
          ok
            ? "🔇 Voice replies muted — I'll keep listening in VC and reply in text."
            : "Not currently in a voice channel.",
          event.id,
        );
        return;
      }
      if (sub === "unmute" || sub === "speak" || sub === "on") {
        const ok = this.voiceManager.setSpeakReplies(event.guild_id, true);
        await this.deps.safeSendReply(
          event.channel_id,
          ok
            ? "🔊 Voice replies enabled — I'll speak my replies aloud in VC."
            : "Not currently in a voice channel.",
          event.id,
        );
        return;
      }
      if (sub === "record" || sub.startsWith("record ")) {
        const flag = sub.slice("record".length).trim();
        if (flag === "off" || flag === "false" || flag === "0") {
          this.voiceManager.setDebugRecording?.(false);
          await this.deps.safeSendReply(
            event.channel_id,
            "⏹ Voice debug recording paused.",
            event.id,
          );
          return;
        }
        this.voiceManager.setDebugRecording?.(true);
        await this.deps.safeSendReply(
          event.channel_id,
          `🔴 Voice debug recording enabled — saving TTS & mic clips to \`${this.deps.config.voiceDebugRecordDir ?? ".data\\voice-debug"}\`. Run \`!voice dump\` anytime to upload the latest clips here.`,
          event.id,
        );
        return;
      }
      if (sub === "dump" || sub.startsWith("dump ")) {
        const rawCount = Number(sub.slice("dump".length).trim());
        const count =
          Number.isFinite(rawCount) && rawCount >= 1 ? Math.min(8, Math.floor(rawCount)) : 4;
        const recs = this.voiceManager.getRecentRecordings?.(count) ?? [];
        if (recs.length === 0) {
          await this.deps.safeSendReply(
            event.channel_id,
            "No recorded voice debug clips yet — speak in VC first, then run `!voice dump`.",
            event.id,
          );
          return;
        }
        const files = recs
          .filter((r) => existsSync(r.filePath))
          .map((r) => ({
            filename: r.filename,
            data: new Uint8Array(readFileSync(r.filePath)),
            contentType: "audio/wav",
          }));
        const summary = recs
          .map(
            (r) =>
              `• \`${r.filename}\` (${Math.round(r.bytes / 1024)} KB)${r.text ? ` — "${r.text.slice(0, 80)}"` : ""}`,
          )
          .join("\n");
        await this.deps.client.sendMessage(
          event.channel_id,
          `🎙️ Latest ${files.length} voice debug clip(s):\n${summary}`.slice(0, MAX_MESSAGE_LENGTH),
          { replyToMessageId: event.id, files },
        );
        return;
      }
      if (sub.startsWith("model")) {
        if (!runtime.permissions.canManageModel) {
          await this.deps.safeSendReply(
            event.channel_id,
            "⛔ Your role does not have permission to change voice model settings.",
            event.id,
          );
          return;
        }
        const modelArgs = argText.slice("model".length).trim().split(/\s+/).filter(Boolean);
        if (modelArgs.length === 0) {
          await this.deps.safeSendReply(
            event.channel_id,
            `🎙️ **Fast voice model:** \`${runtime.voiceModel}\` (reasoning: \`${runtime.voiceReasoningEffort}\`)\nUsage: \`!voice model <model> [low|minimal|none|medium]\``,
            event.id,
          );
          return;
        }
        const nextModel = modelArgs[0].trim();
        const nextEffort = modelArgs[1]
          ? parseReasoningEffort(modelArgs[1])
          : runtime.voiceReasoningEffort;
        if (modelArgs[1] && !nextEffort) {
          await this.deps.safeSendReply(
            event.channel_id,
            `Invalid reasoning effort \`${modelArgs[1]}\`. Use \`none\`, \`minimal\`, \`low\`, \`medium\`, or \`high\`.`,
            event.id,
          );
          return;
        }
        runtime.voiceModel = nextModel;
        runtime.voiceReasoningEffort = nextEffort ?? "low";
        if (runtime.voiceAcpClient) {
          await runtime.voiceAcpClient
            .applyModelSettings({
              model: runtime.voiceModel,
              reasoningEffort: runtime.voiceReasoningEffort,
              contextTier: "default",
            })
            .catch(() => {});
        }
        await this.deps.safeSendReply(
          event.channel_id,
          `✅ Fast voice model updated to \`${runtime.voiceModel}\` (reasoning: \`${runtime.voiceReasoningEffort}\`).`,
          event.id,
        );
        return;
      }
      if (sub === "id" || sub.startsWith("id ") || sub.startsWith("set ")) {
        const nextId = argText.replace(/^(?:id|set)\s*/i, "").trim();
        if (!nextId) {
          await this.deps.safeSendReply(
            event.channel_id,
            `🎙️ Current TTS voice ID: \`${this.deps.config.elvenreaderVoice ?? "your-voice-id"}\`\nUsage: \`!voice id <elvenreader_voice_id>\``,
            event.id,
          );
          return;
        }
        const applied = this.voiceManager.setVoiceId?.(nextId) ?? nextId;
        await this.deps.safeSendReply(
          event.channel_id,
          `✅ Switched live TTS voice to \`${applied}\` (no restart needed).`,
          event.id,
        );
        return;
      }
      if (sub === "wake" || sub.startsWith("wake ")) {
        const mode = sub.slice("wake".length).trim();
        if (mode === "off" || mode === "false" || mode === "0") {
          this.voiceWakeWordEnabled = false;
          await this.deps.safeSendReply(
            event.channel_id,
            "🎙️ Wake-word filter **disabled** — Teto will respond to all speech in VC.",
            event.id,
          );
          return;
        }
        if (mode === "strict") {
          this.voiceWakeWordEnabled = true;
          this.voiceFollowupWindowMs = 0;
          await this.deps.safeSendReply(
            event.channel_id,
            "🎙️ Wake-word filter set to **strict** — every utterance must include `Teto` (follow-up window disabled).",
            event.id,
          );
          return;
        }
        if (mode === "on" || mode === "true" || mode === "1") {
          this.voiceWakeWordEnabled = true;
          this.voiceFollowupWindowMs = Math.max(
            0,
            this.deps.config.voiceFollowupWindowMs ?? 12_000,
          );
          await this.deps.safeSendReply(
            event.channel_id,
            `🎙️ Wake-word filter **enabled** (\`Teto\`, ${Math.round(
              this.voiceFollowupWindowMs / 1000,
            )}s follow-up window).`,
            event.id,
          );
          return;
        }
        const wakeDesc = !this.voiceWakeWordEnabled
          ? "off (responds to everything)"
          : this.voiceFollowupWindowMs > 0
            ? `on (\`Teto\` + ${Math.round(this.voiceFollowupWindowMs / 1000)}s follow-up window)`
            : "strict (`Teto` required on every utterance)";
        await this.deps.safeSendReply(
          event.channel_id,
          `🎙️ **Wake-word mode:** ${wakeDesc}\nUsage: \`!voice wake on\`, \`!voice wake strict\`, or \`!voice wake off\``,
          event.id,
        );
        return;
      }
      const session = this.voiceManager.getSessionStatus(event.guild_id);
      if (!session) {
        await this.deps.safeSendReply(
          event.channel_id,
          `🎙️ **Voice:** not connected. Join a voice channel and I'll auto-join (or run \`!join\`).\nFast LLM: \`${runtime.voiceModel}\` (\`${runtime.voiceReasoningEffort}\`) · ASR: \`${this.deps.config.asrModel ?? "qwen3-asr"}\` · TTS: \`${this.deps.config.ttsModel ?? "omnivoice"}\``,
          event.id,
        );
        return;
      }
      await this.deps.safeSendReply(
        event.channel_id,
        [
          `🎙️ **Voice:** connected to <#${session.voice_channel_id}> (\`${session.state}\`)`,
          `• Bound text channel: <#${session.text_channel_id}>`,
          `• Spoken replies: ${session.speak_replies ? "🔊 on (`!voice mute` to silence)" : "🔇 muted (`!voice unmute` to enable)"}`,
          `• Fast LLM: \`${runtime.voiceModel}\` (\`${runtime.voiceReasoningEffort}\`) → escalates big tasks to \`${runtime.activeModel ?? "default"}\``,
          `• Wake phrase: ${
            !this.voiceWakeWordEnabled
              ? "off"
              : this.voiceFollowupWindowMs > 0
                ? `\`Teto\` (+${Math.round(this.voiceFollowupWindowMs / 1000)}s follow-up)`
                : "`Teto` (strict)"
          } · Audit chat: ${this.deps.config.voiceAuditToVcChat !== false ? "on (in VC text)" : "off"}`,
          `• Audio: ASR \`${this.deps.config.asrModel ?? "qwen3-asr"}\` · TTS \`${this.deps.config.ttsModel ?? "omnivoice"}\``,
          `• Utterances heard: ${session.utterances_transcribed}`,
        ].join("\n"),
        event.id,
      );
      return;
    }

    // !join [channel_id | channel_name]
    let targetChannelId: string | null = null;
    if (argText) {
      const mentionMatch = /^<#(\d{17,22})>$/.exec(argText);
      if (mentionMatch) {
        targetChannelId = mentionMatch[1];
      } else if (/^\d{17,22}$/.test(argText)) {
        targetChannelId = argText;
      } else if (this.deps.client.listChannels) {
        try {
          const allChannels = await this.deps.client.listChannels(event.guild_id);
          const voiceChannels = allChannels.filter((c) => c.type === 2 || c.type_name === "voice");
          const needle = argText.toLowerCase();
          const exact = voiceChannels.find((c) => c.name.toLowerCase() === needle);
          const partial = voiceChannels.find((c) => c.name.toLowerCase().includes(needle));
          targetChannelId = (exact ?? partial)?.id ?? null;
        } catch (err) {
          this.deps.log(
            `[user:${runtime.userId}] Failed to list voice channels: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      if (!targetChannelId) {
        await this.deps.safeSendReply(
          event.channel_id,
          `⚠️ Couldn't find a voice channel matching \`${argText}\`.`,
          event.id,
        );
        return;
      }
    } else {
      targetChannelId = this.voiceGateway.getUserVoiceChannelId(event.guild_id, event.author.id);
      if (!targetChannelId && this.deps.client.listChannels) {
        try {
          const allChannels = await this.deps.client.listChannels(event.guild_id);
          const voiceChannels = allChannels.filter((c) => c.type === 2 || c.type_name === "voice");
          if (voiceChannels.length === 1) {
            targetChannelId = voiceChannels[0].id;
          } else if (voiceChannels.length === 0) {
            await this.deps.safeSendReply(
              event.channel_id,
              "⚠️ I don't see any voice channels in this server yet — create a voice channel (and make sure I have View/Connect/Speak access) and run `!join` again!",
              event.id,
            );
            return;
          } else {
            const listStr = voiceChannels.map((c) => `• <#${c.id}> (\`${c.name}\`)`).join("\n");
            await this.deps.safeSendReply(
              event.channel_id,
              `Join a voice channel first or specify one with \`!join <name>\`:\n${listStr}`,
              event.id,
            );
            return;
          }
        } catch {
          // Fall through to generic message
        }
      }
      if (!targetChannelId) {
        await this.deps.safeSendReply(
          event.channel_id,
          "Join a voice channel first, or run `!join <channel_name>`.",
          event.id,
        );
        return;
      }
    }

    try {
      const adapterCreator = this.voiceGateway.getVoiceAdapterCreator(event.guild_id);
      const status = await this.voiceManager.join({
        guildId: event.guild_id,
        channelId: targetChannelId,
        textChannelId: event.channel_id,
        adapterCreator,
      });
      this.warmUpVoiceAgentsForGuild(event.guild_id, status.voice_channel_id);
      await this.deps.safeSendReply(
        event.channel_id,
        `🎙️ Joined <#${status.voice_channel_id}> and listening! Fast replies use \`${runtime.voiceModel}\` (\`${runtime.voiceReasoningEffort}\`) and bigger tasks route automatically to \`${runtime.activeModel ?? "default"}\`.`,
        event.id,
      );
    } catch (err) {
      const msg = redactToken(
        err instanceof Error ? err.message : String(err),
        this.deps.tokenProvider?.(),
      ).slice(0, 300);
      await this.deps.safeSendReply(event.channel_id, `⚠️ ${msg}`, event.id);
    }
  }

  ensureVoiceAcpClient(runtime: UserRuntime): AcpClientLike | null {
    if (this.deps.isDisposed()) {
      return null;
    }
    if (runtime.voiceAcpClient) {
      return runtime.voiceAcpClient;
    }
    if (this.deps.voiceAcpClientFactory) {
      runtime.voiceAcpClient = this.deps.voiceAcpClientFactory(
        runtime.userId,
        runtime.voiceModel,
        runtime.voiceReasoningEffort,
      );
      return runtime.voiceAcpClient;
    }
    if (this.deps.config.mode !== "acp") {
      return null;
    }

    const invocation = resolveCopilotCliInvocation(
      this.deps.config.cliPath,
      process.platform,
      this.deps.baseEnv,
    );
    const cwd = this.deps.ensureUserWorkingDir(runtime.permissions);
    const sanitizedEnv = buildSanitizedChildEnv(this.deps.baseEnv, {
      copilotGithubToken: this.deps.config.copilotGithubToken,
    });

    if (this.deps.acpDaemonClient) {
      const envRecord: Record<string, string> = {};
      for (const [k, v] of Object.entries(sanitizedEnv)) {
        if (typeof v === "string") {
          envRecord[k] = v;
        }
      }
      runtime.voiceAcpClient = new RemoteAcpClient({
        daemon: this.deps.acpDaemonClient,
        workerKey: `voice:${runtime.userId}`,
        spec: {
          command: invocation.command,
          prefixArgs: invocation.prefixArgs,
          cwd,
          env: envRecord,
          allowAll: false,
          allowAllTools: false,
          autoApprovePermissions: false,
          mcpServers: [],
          restricted: true,
          disallowTempDir: true,
          noCustomInstructions: true,
          disableBuiltinMcps: true,
          availableTools: [],
          initialModel: runtime.voiceModel,
          initialReasoningEffort: runtime.voiceReasoningEffort,
          initialContextTier: "default",
          logLabel: `user:${runtime.userId}/voice-fast`,
        },
        onSessionIdChanged: (newSessionId) => {
          runtime.voiceSessionId = newSessionId;
        },
        onLog: (msg) => this.deps.log(`[user:${runtime.userId}/voice-fast] ${msg}`),
      });
      return runtime.voiceAcpClient;
    }

    // Lightweight fast voice ACP client: low-latency model, low reasoning, zero tool/MCP overhead.
    // Bigger tasks needing tools or deep reasoning are delegated to the user's main session ACP.
    runtime.voiceAcpClient = new CopilotAcpClient({
      command: invocation.command,
      prefixArgs: invocation.prefixArgs,
      cwd,
      env: sanitizedEnv,
      allowAll: false,
      allowAllTools: false,
      autoApprovePermissions: false,
      mcpServers: [],
      restricted: true,
      disallowTempDir: true,
      noCustomInstructions: true,
      disableBuiltinMcps: true,
      availableTools: [],
      initialModel: runtime.voiceModel,
      initialReasoningEffort: runtime.voiceReasoningEffort,
      initialContextTier: "default",
      tokenProvider: this.deps.tokenProvider,
      onSessionIdChanged: (newSessionId) => {
        runtime.voiceSessionId = newSessionId;
      },
      onLog: (msg) => this.deps.log(`[user:${runtime.userId}/voice-fast] ${msg}`),
    });
    return runtime.voiceAcpClient;
  }

  private warmUpVoiceAgentsForGuild(guildId: string, voiceChannelId: string): void {
    const members = this.voiceGateway?.getVoiceChannelMembers(guildId, voiceChannelId) ?? [];
    const targets = new Set<string>(members.filter((id) => this.deps.userRuntimes.has(id)));
    if (
      targets.size === 0 &&
      this.deps.primaryUserId &&
      this.deps.userRuntimes.has(this.deps.primaryUserId)
    ) {
      targets.add(this.deps.primaryUserId);
    }
    for (const userId of targets) {
      const runtime = this.deps.userRuntimes.get(userId);
      if (!runtime) continue;
      const client = this.ensureVoiceAcpClient(runtime);
      if (client) {
        void client.ensureReady(runtime.voiceSessionId).catch((err) => {
          this.deps.log(
            `[user:${runtime.userId}/voice-fast] Warm-up error: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
      }
    }
  }
}
