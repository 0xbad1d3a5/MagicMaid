import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { AcpClientLike, AcpWorkerSpec } from "../acp/acp-daemon-protocol.js";
import type { AcpHttpMcpServerSpec, AcpMcpServerSpec } from "../acp/copilot-acp.js";
import { RemoteAcpClient, type AcpDaemonClient } from "../acp/remote-acp-client.js";
import type { ChatTokens } from "../access/chat-tokens.js";
import { can } from "../access/policy.js";
import {
  buildSanitizedChildEnv,
  resolveCopilotCliInvocation,
  type RolePermissionProfile,
} from "../access/roles.js";
import { DEFAULT_SUBAGENT_LIMIT, type CopilotBridgeConfig } from "../core/config.js";
import { resolveAssetsPath, resolveDistEntrypoint } from "../core/paths.js";
import { JOBS_ADMIN_RUN_TOOL_NAME, JOBS_MCP_TOOL_NAMES, TETO_MCP_SERVER_NAME } from "../jobs/job-tools.js";
import { DISCORD_MCP_SERVER_NAME } from "../mcp/server.js";
import type { ModelController } from "../models/model-controller.js";
import { readModelOptions, type ModelOptions } from "../models/model-options.js";
import { describeSandbox } from "../sandbox/docker-sandbox.js";
import { releaseStaleSubagents, SubagentSlots } from "../subagents/subagent-slots.js";
import { buildSideQuestionWorkerSpec, resolveSideQuestionDisabledMcpServers } from "./ask.js";
import type { Chat } from "./chat.js";
import type { OneOffRequest } from "./helpers.js";
import { ensureGitBoundary, type InstructionStore } from "./instructions.js";

const ONE_OFF_PREFIX = "one-off:";
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface WorkersDeps {
  readonly config: CopilotBridgeConfig;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly daemon: AcpDaemonClient;
  readonly tokens: ChatTokens | null;
  readonly instructions: InstructionStore | null;
  models(): ModelController;
  jobsEnabled(): boolean;
  /** Counts a session's credits for whoever caused it. */
  rememberSession(userId: string, sessionId: string): void;
  log(message: string): void;
}

/** Sets up Copilot processes in the manager: which folder, tools and access each one gets. */
export class Workers {
  private readonly instanceId = randomUUID();
  /** Restarts that never confirmed what they loaded, so such a process isn't restarted every turn. */
  private readonly unconfirmedInstructions = new Map<string, string>();

  constructor(private readonly deps: WorkersDeps) {}

  forChat(chat: Chat): AcpClientLike {
    const { person, thread } = chat;
    const logLabel = `user:${person.userId}/${thread ? `thread:${thread.thread_id}` : person.role}`;
    return new RemoteAcpClient({
      daemon: this.deps.daemon,
      workerKey: chat.key,
      spec: this.chatSpec(chat, logLabel),
      onSessionIdChanged: (sessionId) => chat.useSession(sessionId),
      onLog: (msg) => this.deps.log(`[${logLabel}] ${msg}`),
    });
  }

  /** A short-lived Copilot process without tools, outside any chat. */
  private oneOff(userId: string | null, model?: string): RemoteAcpClient {
    const { config, baseEnv } = this.deps;
    return new RemoteAcpClient({
      daemon: this.deps.daemon,
      workerKey: `${ONE_OFF_PREFIX}${this.instanceId}:${randomUUID()}`,
      spec: buildSideQuestionWorkerSpec({
        invocation: resolveCopilotCliInvocation(config.cliPath, process.platform, baseEnv),
        cwd: config.cwd,
        env: buildSanitizedChildEnv(baseEnv, { copilotGithubToken: config.copilotGithubToken }),
        model,
        disableMcpServers: resolveSideQuestionDisabledMcpServers(config),
        logLabel: "one-off",
      }),
      onSessionIdChanged: (sessionId) => {
        if (userId) this.deps.rememberSession(userId, sessionId);
      },
      onLog: (msg) => this.deps.log(`[one-off] ${msg}`),
    });
  }

  /** Runs one prompt outside any chat, with the credits counted for `userId`. Null when it takes too long. */
  async runOneOff(userId: string, request: OneOffRequest): Promise<string | null> {
    const client = this.oneOff(userId, request.model);
    try {
      const result = await client.prompt(request.prompt, { timeoutMs: request.timeoutMs });
      return result.timedOut ? null : result.text;
    } finally {
      client.destroy();
    }
  }

  /** Which options each model has. Runs no prompt. */
  async readModelOptions(): Promise<Record<string, ModelOptions>> {
    const client = this.oneOff(null);
    try {
      return await readModelOptions(client);
    } finally {
      client.destroy();
    }
  }

  /** True for one-off processes a previous Teto was still waiting for. */
  isAbandoned(workerKey: string): boolean {
    return workerKey.startsWith(ONE_OFF_PREFIX) && !workerKey.startsWith(`${ONE_OFF_PREFIX}${this.instanceId}:`);
  }

  /** Creates the folder someone's Copilot works in, if needed. */
  workingDir(permissions: RolePermissionProfile): string {
    if (permissions.restricted) {
      try {
        mkdirSync(permissions.cwd, { recursive: true });
        ensureGitBoundary(permissions.cwd);
        if (
          permissions.sandbox?.workspaceDir &&
          permissions.sandbox.workspaceMode !== "volume"
        ) {
          mkdirSync(permissions.sandbox.workspaceDir, { recursive: true });
        }
      } catch (err) {
        this.deps.log(
          `Failed to create sandbox directory ${permissions.cwd}: ${errorText(err)}`,
        );
      }
    }
    return permissions.cwd;
  }

  private chatSpec(chat: Chat, logLabel: string): AcpWorkerSpec {
    const permissions = chat.access;
    const invocation = resolveCopilotCliInvocation(
      this.deps.config.cliPath,
      process.platform,
      this.deps.baseEnv,
    );
    const cwd = this.workingDir(permissions);
    const sanitizedEnv = buildSanitizedChildEnv(this.deps.baseEnv, {
      copilotGithubToken: this.deps.config.copilotGithubToken,
      customInstructionsDir: permissions.customInstructionsDir,
    });
    const envRecord: Record<string, string> = {};
    for (const [k, v] of Object.entries(sanitizedEnv)) {
      if (typeof v === "string") {
        envRecord[k] = v;
      }
    }
    const settings = this.deps.models().settingsFor(chat);
    const policy = this.chatPolicy(chat);
    const subagents = this.subagentSetup(chat);
    return {
      command: invocation.command,
      prefixArgs: [...invocation.prefixArgs, ...subagents.args],
      cwd,
      env: { ...envRecord, ...subagents.env },
      allowAll: permissions.allowAll,
      allowAllTools: permissions.allowAllTools,
      autoApprovePermissions: permissions.autoApprovePermissions,
      mcpServers: permissions.mcpServers ? policy.mcpServers : undefined,
      restricted: permissions.restricted,
      disallowTempDir: permissions.disallowTempDir,
      noCustomInstructions: permissions.noCustomInstructions,
      disableBuiltinMcps: permissions.disableBuiltinMcps,
      allowMcpInstructions: Boolean(this.deps.instructions),
      disableMcpServers: permissions.disableMcpServers
        ? [...permissions.disableMcpServers]
        : undefined,
      availableTools: policy.availableTools && [...policy.availableTools, ...subagents.tools],
      allowTools: policy.allowTools,
      denyTools: policy.denyTools,
      initialModel: settings.model,
      initialReasoningEffort: settings.reasoningEffort,
      initialContextTier: settings.contextTier,
      logLabel,
    };
  }

  private get subagentsFolder(): string {
    return path.join(path.dirname(this.deps.config.sessionIdFilePath), "subagents");
  }

  /**
   * Lets sandboxed chats start subagents, which get the same tools and instructions as the chat. The plugin asks Teto
   * before each one (src/subagent-hook.ts), so the tool is never there without the limit.
   */
  private subagentSetup({ access, person, key }: Chat): { tools: string[]; args: string[]; env: Record<string, string> } {
    const limit = this.deps.config.subagentLimit ?? DEFAULT_SUBAGENT_LIMIT;
    if (!access.restricted || !access.sandbox || limit === 0) return { tools: [], args: [], env: {} };
    return {
      tools: ["task"],
      args: ["--plugin-dir", resolveAssetsPath("copilot-plugin")],
      env: {
        TETO_SUBAGENT_HOOK: resolveDistEntrypoint("subagent-hook.js"),
        TETO_SUBAGENT_SLOTS: path.join(this.subagentsFolder, person.userId),
        TETO_SUBAGENT_CHAT: key,
        TETO_SUBAGENT_LIMIT: String(limit),
        TETO_SUBAGENT_NOTE: describeSandbox(access.sandbox),
        ...(this.deps.instructions ? { TETO_USER_INSTRUCTIONS_FILE: this.deps.instructions.pathFor(person.userId) } : {}),
      },
    };
  }

  /** The chat's reply or its process has ended, and its subagents with it. Copilot doesn't report the ones it stopped. */
  subagentsEnded({ person, key }: Chat): void {
    try {
      new SubagentSlots(path.join(this.subagentsFolder, person.userId)).releaseChat(key);
    } catch (err) {
      this.deps.log(`[${key}] Couldn't clear its subagents: ${errorText(err)}`);
    }
  }

  /** Clears what a crash left behind. */
  keepSubagentsOf(runningChats: ReadonlySet<string>): void {
    try {
      releaseStaleSubagents(this.subagentsFolder, runningChats);
    } catch (err) {
      this.deps.log(`Couldn't clear old subagents: ${errorText(err)}`);
    }
  }

  /**
   * Per-conversation MCP servers and tool policy. Workers get a `teto` server bound to their own
   * conversation: it carries the owner's `!instructions` and, with background jobs enabled, the job
   * tools (authenticated by token). Sandbox commands then become tracked too.
   */
  private chatPolicy({ person, access: perms, key: laneKey }: Chat): {
    mcpServers: Array<AcpMcpServerSpec | AcpHttpMcpServerSpec>;
    availableTools: string[] | undefined;
    allowTools: string[] | undefined;
    denyTools: string[] | undefined;
  } {
    const ownServers = (perms.mcpServers ?? []).map((s) => ({ ...s, args: [...s.args], env: [...s.env] }));
    const mcpServers: Array<AcpMcpServerSpec | AcpHttpMcpServerSpec> = [...ownServers];
    let availableTools = perms.availableTools ? [...perms.availableTools] : undefined;
    let allowTools = perms.allowTools ? [...perms.allowTools] : undefined;
    let denyTools = perms.denyTools ? [...perms.denyTools] : undefined;
    const tetoEnv: AcpMcpServerSpec["env"] = [];
    const addTetoServer = () => {
      if (tetoEnv.length === 0) return;
      mcpServers.push({
        name: TETO_MCP_SERVER_NAME,
        command: process.execPath,
        args: [resolveDistEntrypoint("teto-mcp.js")],
        env: tetoEnv,
      });
    };
    if (this.deps.instructions) {
      tetoEnv.push(
        {
          name: "TETO_USER_INSTRUCTIONS_FILE",
          value: this.deps.instructions.pathFor(person.userId),
        },
        { name: "TETO_INSTRUCTIONS_LOADED_FILE", value: this.deps.instructions.loadedPathFor(laneKey) },
      );
    }
    const apiUrl = this.deps.config.httpBaseUrl?.trim();
    if (!this.deps.tokens || !apiUrl) {
      addTetoServer();
      return { mcpServers, availableTools, allowTools, denyTools };
    }
    const token = this.deps.tokens.issue(laneKey, person.userId);
    for (const server of ownServers) {
      if (server.name === "sandbox") {
        server.env = server.env.filter((e) => e.name !== "MAGIC_MAID_API_URL");
        server.env.push({ name: "MAGIC_MAID_API_URL", value: apiUrl }, { name: "MAGIC_MAID_CHAT_TOKEN", value: token });
        if (this.deps.jobsEnabled()) server.env.push({ name: "MAGIC_MAID_JOBS_ENABLED", value: "true" });
      }
    }
    const isAdmin = perms.role === "admin";
    if (can({ userId: person.userId, role: perms.role }, "teto.api")) {
      mcpServers.push({
        type: "http",
        name: DISCORD_MCP_SERVER_NAME,
        url: `${apiUrl.replace(/\/+$/, "")}/mcp`,
        headers: [{ name: "Authorization", value: `Bearer ${token}` }],
      });
    }
    const canRunJobs = this.deps.jobsEnabled() && (isAdmin || (perms.sandboxMode === "docker" && Boolean(perms.sandbox)));
    if (canRunJobs) {
      tetoEnv.push(
        { name: "MAGIC_MAID_API_URL", value: apiUrl },
        { name: "MAGIC_MAID_CHAT_TOKEN", value: token },
        { name: "MAGIC_MAID_JOBS_ROLE", value: isAdmin ? "admin" : "user" },
      );
      if (availableTools && availableTools.length > 0) {
        availableTools = Array.from(
          new Set([...availableTools, ...JOBS_MCP_TOOL_NAMES, ...(isAdmin ? [JOBS_ADMIN_RUN_TOOL_NAME] : [])]),
        );
      }
      if (allowTools && (allowTools.length > 0 || perms.restricted)) {
        allowTools = Array.from(new Set([...allowTools, TETO_MCP_SERVER_NAME]));
      }
      if (isAdmin && this.deps.config.jobsAdminShell === "replace") {
        denyTools = Array.from(new Set([...(denyTools ?? []), "shell"]));
      }
    }
    addTetoServer();
    return { mcpServers, availableTools, allowTools, denyTools };
  }

  /**
   * Copilot reads instructions only when a session starts or resumes, so a chat whose process started
   * with different ones is restarted on the same session. Comparing against what the process recorded
   * also covers changes made before an http.js reload or by editing the files directly.
   */
  async loadCurrentInstructions(chat: Chat): Promise<void> {
    const store = this.deps.instructions;
    if (!store) return;
    const { worker, key: laneKey, sessionId } = chat;
    try {
      const wanted = store.currentDigest(chat.person.userId);
      const isCurrent = () => store.loadedDigest(laneKey) === wanted;
      // The MCP server records what it loaded as it starts, slightly after the session may be ready.
      const settles = async () => {
        for (let i = 0; i < 60 && !isCurrent(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
        return isCurrent();
      };
      if (isCurrent() || this.unconfirmedInstructions.get(laneKey) === wanted) return;
      if (!worker.connected) {
        await worker.ensureReady(sessionId);
        if (await settles()) return;
      }
      this.deps.log(`[${laneKey}] Restarting the Copilot process to load changed instructions`);
      await worker.restart(worker.currentSessionId ?? sessionId);
      if (await settles()) this.unconfirmedInstructions.delete(laneKey);
      else this.unconfirmedInstructions.set(laneKey, wanted);
      // The process starts with the model it was first created with; reapply this chat's current choice.
      await this.deps.models().applySettings(chat);
    } catch (err) {
      // The prompt that follows starts the worker again and reports a persistent failure itself.
      this.deps.log(`[${laneKey}] Instruction restart failed: ${errorText(err)}`);
    }
  }
}
