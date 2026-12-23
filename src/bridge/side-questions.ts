import type { AcpTurnMetadata, AcpTurnSummary, AcpWorkerSpec } from "../acp/acp-daemon-protocol.js";
import type { AcpPromptResult } from "../acp/copilot-acp.js";
import { RemoteAcpClient, type AcpDaemonClient } from "../acp/remote-acp-client.js";
import { buildSanitizedChildEnv, resolveCopilotCliInvocation } from "../access/roles.js";
import type { CopilotBridgeConfig } from "../core/config.js";
import type { DiscordEventRecord } from "../discord/events.js";
import { MAX_MESSAGE_LENGTH } from "../discord/rest-client.js";
import type { ModelController } from "../models/model-controller.js";
import { splitDiscordMessage } from "../replies/format.js";
import type { Outbox } from "../replies/outbox.js";
import {
  buildSideQuestionPrompt,
  buildSideQuestionWorkerSpec,
  extractRecentSessionContext,
  resolveSideQuestionDisabledMcpServers,
} from "./ask.js";
import type { ChatRef } from "./chat.js";
import type { Chats } from "./chats.js";
import type { CopilotBridgeDiscordClient } from "./helpers.js";
import type { Workers } from "./workers.js";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface SideQuestionsDeps {
  readonly config: CopilotBridgeConfig;
  readonly client: CopilotBridgeDiscordClient;
  readonly daemon: AcpDaemonClient;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly chats: Chats;
  readonly workers: Workers;
  readonly models: ModelController;
  readonly outbox: Outbox;
  rememberSession(userId: string, sessionId: string): void;
  /** Nothing is being answered any more. */
  settled(): void;
  redact(text: string): string;
  isStopped(): boolean;
  log(message: string): void;
}

/** `!ask`: quick questions about a chat, answered by a separate process without touching the chat itself. */
export class SideQuestions {
  private readonly lastAnswers = new Map<string, string>();
  private readonly running = new Set<Promise<void>>();
  /** Questions the Copilot manager hasn't received yet. */
  private readonly startingIds = new Set<string>();
  private readonly clients = new Set<RemoteAcpClient>();

  constructor(private readonly deps: SideQuestionsDeps) {}

  get idle(): boolean {
    return this.running.size === 0;
  }

  /** True while a question would be lost if Teto restarted now. */
  get starting(): boolean {
    return this.startingIds.size > 0;
  }

  ask(event: DiscordEventRecord, chat: ChatRef, question: string): void {
    const target = { userId: chat.person.userId, channelId: event.channel_id, triggerMessageId: event.id };
    this.track(
      this.start(event, chat, question)
        .catch((err) => this.postFailure(target, err))
        .finally(() => this.startingIds.delete(event.id)),
    );
  }

  /** Follows a question the previous process asked. */
  resume(turn: AcpTurnSummary): Promise<void> {
    const meta = turn.metadata!;
    // The process already exists, so its spec isn't needed again.
    const client = this.createClient(meta.userId, turn.workerKey, {} as AcpWorkerSpec);
    const task = this.follow(meta, client, () => turn.turnId, () => client.attachTurn(turn.turnId));
    this.track(task);
    return task;
  }

  stop(): void {
    for (const client of this.clients) client.stop();
  }

  private track(task: Promise<void>): void {
    this.running.add(task);
    void task
      .catch((err) => this.deps.log(`!ask failed: ${errorText(err)}`))
      .finally(() => {
        this.running.delete(task);
        this.deps.settled();
      });
  }

  private async start(event: DiscordEventRecord, chat: ChatRef, question: string): Promise<void> {
    const { config, baseEnv, outbox } = this.deps;
    const { userId, permissions } = chat.person;
    const cacheKey = `${userId}:${event.channel_id}`;
    if (!question) {
      const previous = this.lastAnswers.get(cacheKey);
      if (previous) {
        const chunks = splitDiscordMessage(
          `-# 💬 Last side question (\`!ask\`)\n\n${previous}`,
          MAX_MESSAGE_LENGTH,
        );
        await outbox.post(event.channel_id, event.id, null, chunks);
        return;
      }
      await outbox.send(
        event.channel_id,
        "Usage: `!ask <question>` *(alias: `!btw`)* — Ask a quick tool-free side question using this chat's context without interrupting or modifying the session.",
        event.id,
      );
      return;
    }

    this.startingIds.add(event.id);
    const effective = this.deps.models.settingsFor(chat);
    const modelLabel = effective.model ?? "default";
    const emoji = config.progressEmoji?.trim() || "⏳";
    let progressMessageId: string | null = null;
    try {
      const sent = await this.deps.client.sendMessage(
        event.channel_id,
        `${emoji} **Side question…** (\`!ask\` · \`${modelLabel}\`)`,
        { replyToMessageId: event.id, silent: true },
      );
      progressMessageId = sent.id;
    } catch {
      // Non-fatal if progress indicator fails to post
    }

    const sessionId = chat.thread ? chat.thread.session_id : this.deps.chats.main(userId).sessionId;
    const sessionContext = extractRecentSessionContext(sessionId);
    const quotedContext = event.referenced_message
      ? `[Replying to ${
          event.referenced_message.author.global_name ?? event.referenced_message.author.username
        }: ${event.referenced_message.content.slice(0, 1_500)}]`
      : null;

    const prompt = buildSideQuestionPrompt(question, sessionContext, quotedContext);
    const invocation = resolveCopilotCliInvocation(
      config.cliPath,
      process.platform,
      baseEnv,
    );
    const cwd = this.deps.workers.workingDir(permissions);
    const disableMcpServers = resolveSideQuestionDisabledMcpServers(config);
    const childEnv = buildSanitizedChildEnv(baseEnv, {
      copilotGithubToken: config.copilotGithubToken,
    });
    // 0 means no limit for normal replies, but a side question should be quick.
    const timeoutMs = config.timeoutMs > 0 ? Math.min(Math.max(15_000, config.timeoutMs), 120_000) : 120_000;
    const target = { userId, channelId: event.channel_id, triggerMessageId: event.id, progressMessageId };

    const client = this.createClient(
      userId,
      `ask:${event.id}`,
      buildSideQuestionWorkerSpec({
        invocation,
        cwd,
        env: childEnv,
        model: effective.model,
        reasoningEffort: effective.reasoningEffort,
        disableMcpServers,
        denyTools: config.userDenyTools,
        logLabel: `user:${userId}/ask`,
      }),
    );
    let turnId: string | null = null;
    await this.follow(target, client, () => turnId, () =>
      client.prompt(prompt, {
        timeoutMs,
        turnMetadata: { ...target, sideQuestion: true },
        onTurnStarted: (id) => {
          turnId = id;
          this.startingIds.delete(event.id);
        },
      }),
    );
  }

  private createClient(userId: string, workerKey: string, spec: AcpWorkerSpec): RemoteAcpClient {
    return new RemoteAcpClient({
      daemon: this.deps.daemon,
      workerKey,
      spec,
      onSessionIdChanged: (sessionId) => this.deps.rememberSession(userId, sessionId),
      onLog: (msg) => this.deps.log(`[user:${userId}/ask] ${msg}`),
    });
  }

  /** Posts the answer to an `!ask` running in the Copilot manager. If Teto restarts first, the next process does. */
  private async follow(
    target: AcpTurnMetadata,
    client: RemoteAcpClient,
    turnId: () => string | null,
    run: () => Promise<AcpPromptResult>,
  ): Promise<void> {
    this.clients.add(client);
    try {
      const outcome = await run().then(
        (result) => ({ result }),
        (err: unknown) => ({ err }),
      );
      if (this.deps.isStopped()) return;
      if ("err" in outcome) await this.postFailure(target, outcome.err);
      else await this.postAnswer(target, outcome.result.timedOut ? null : outcome.result.text);
      const id = turnId();
      if (id) await this.deps.daemon.ackTurn(id).catch(() => {});
      client.destroy();
    } finally {
      this.clients.delete(client);
    }
  }

  /** `null` means it took too long. */
  private async postAnswer(target: AcpTurnMetadata, text: string | null): Promise<void> {
    const answer = text === null ? "" : this.deps.redact(text.trim());
    if (answer) this.lastAnswers.set(`${target.userId}:${target.channelId}`, answer);
    const chunks =
      text === null
        ? ["⚠️ Side question timed out."]
        : answer
          ? splitDiscordMessage(`-# 💬 Side question (\`!ask\` · not added to session)\n\n${answer}`, MAX_MESSAGE_LENGTH)
          : ["*(No text output for side question.)*"];
    await this.deps.outbox.post(target.channelId, target.triggerMessageId, target.progressMessageId ?? null, chunks);
  }

  private async postFailure(target: AcpTurnMetadata, err: unknown): Promise<void> {
    const reason = this.deps.redact(errorText(err)).slice(0, 400);
    await this.deps.outbox.post(target.channelId, target.triggerMessageId, target.progressMessageId ?? null, [
      `⚠️ Side question failed: ${reason}`,
    ]);
  }
}
