import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AcpWorkerSpec } from "../acp/acp-daemon-protocol.js";
import {
  DEFAULT_USER_DENY_TOOLS,
  DEFAULT_USER_DISABLED_MCPS,
  type CopilotBridgeConfig,
  type ReasoningEffort,
} from "../config.js";

const BRIDGE_HEADER_RE = /^\[Discord message in channel \d+ from [^\n]+\]\r?\n/;
const BRIDGE_FOOTER_RE =
  /\r?\n\r?\n\(Note: Your final text output will automatically be posted back as a Discord reply to this message; do not duplicate the same reply using send_message\.\)\s*$/;

function cleanBridgeUserContent(raw: string): string {
  return raw.replace(BRIDGE_HEADER_RE, "").replace(BRIDGE_FOOTER_RE, "").trim();
}

export interface SessionContextOptions {
  maxTurns?: number;
  maxChars?: number;
  sessionStateRoot?: string;
}

/**
 * Extracts a concise recent transcript (latest compaction summary + last N user/assistant turns)
 * from a Copilot CLI session's `events.jsonl` for read-only `!ask` / `!btw` side questions.
 */
export function extractRecentSessionContext(
  sessionId: string | null | undefined,
  options: SessionContextOptions = {},
): string {
  const sid = sessionId?.trim();
  if (!sid) return "";

  const maxTurns = Math.max(1, options.maxTurns ?? 15);
  const maxChars = Math.max(2_000, options.maxChars ?? 24_000);
  const root = options.sessionStateRoot ?? path.join(os.homedir(), ".copilot", "session-state");
  const eventsPath = path.join(root, sid, "events.jsonl");
  if (!existsSync(eventsPath)) {
    return "";
  }

  let rawText: string;
  try {
    rawText = readFileSync(eventsPath, "utf8");
  } catch {
    return "";
  }

  let latestSummary = "";
  const turns: Array<{ user: string; assistant: string }> = [];
  let curUser: string | null = null;
  let curFinalAsst = "";
  let curLastAsst = "";

  const flushTurn = () => {
    if (curUser === null) return;
    const assistant = (curFinalAsst || curLastAsst).trim();
    if (curUser || assistant) {
      turns.push({ user: curUser, assistant });
    }
    curUser = null;
    curFinalAsst = "";
    curLastAsst = "";
  };

  for (const line of rawText.split(/\r?\n/)) {
    if (!line) continue;
    let ev: { type?: string; data?: Record<string, unknown> };
    try {
      ev = JSON.parse(line) as { type?: string; data?: Record<string, unknown> };
    } catch {
      continue;
    }
    const data = ev.data ?? {};
    if (ev.type === "session.compaction_complete") {
      const summary = typeof data.summaryContent === "string" ? data.summaryContent.trim() : "";
      if (summary) latestSummary = summary;
    } else if (ev.type === "user.message") {
      flushTurn();
      const raw =
        typeof data.content === "string"
          ? data.content
          : typeof data.transformedContent === "string"
            ? data.transformedContent
            : "";
      curUser = cleanBridgeUserContent(raw);
    } else if (ev.type === "assistant.message" && curUser !== null) {
      const content = typeof data.content === "string" ? data.content.trim() : "";
      const toolRequests = Array.isArray(data.toolRequests) ? data.toolRequests : [];
      if (content) {
        curLastAsst = content;
        if (toolRequests.length === 0) {
          curFinalAsst = content;
        }
      }
    }
  }
  flushTurn();

  const recentTurns = turns.slice(-maxTurns);
  const formattedTurns = recentTurns.map((t) => {
    const u = t.user.length > 1_200 ? `${t.user.slice(0, 1_200)}…` : t.user;
    const a = t.assistant.length > 2_000 ? `${t.assistant.slice(0, 2_000)}…` : t.assistant;
    return `User: ${u || "(empty)"}\nAssistant: ${a || "(in progress)"}`;
  });

  // Pack from newest turn backward so we never drop the most recent context
  const kept: string[] = [];
  let used = 0;
  const summaryBudget = latestSummary ? Math.min(4_000, Math.floor(maxChars * 0.25)) : 0;
  const turnsBudget = maxChars - summaryBudget;
  for (let i = formattedTurns.length - 1; i >= 0; i--) {
    const block = formattedTurns[i];
    if (used + block.length + 2 > turnsBudget && kept.length > 0) {
      break;
    }
    kept.unshift(block);
    used += block.length + 2;
  }

  const sections: string[] = [];
  if (latestSummary) {
    const trimmedSummary =
      latestSummary.length > summaryBudget
        ? `${latestSummary.slice(0, summaryBudget)}…`
        : latestSummary;
    sections.push(`Earlier conversation summary:\n${trimmedSummary}`);
  }
  if (kept.length > 0) {
    sections.push(`Recent conversation turns:\n${kept.join("\n\n")}`);
  }
  return sections.join("\n\n");
}

export function resolveSideQuestionDisabledMcpServers(config: CopilotBridgeConfig): string[] {
  const names = new Set<string>([
    "discord",
    ...(config.userDisabledMcps ?? DEFAULT_USER_DISABLED_MCPS),
  ]);
  try {
    const mcpConfigPath = path.join(os.homedir(), ".copilot", "mcp-config.json");
    if (existsSync(mcpConfigPath)) {
      const parsed = JSON.parse(readFileSync(mcpConfigPath, "utf8")) as {
        mcpServers?: Record<string, unknown>;
      };
      if (parsed?.mcpServers && typeof parsed.mcpServers === "object") {
        for (const name of Object.keys(parsed.mcpServers)) {
          if (name.trim()) names.add(name.trim());
        }
      }
    }
  } catch {
    // Ignore unreadable or malformed user mcp-config.json
  }
  return Array.from(names);
}

export function buildSideQuestionPrompt(
  question: string,
  sessionContext: string,
  quotedContext?: string | null,
): string {
  const parts: string[] = [
    "[Side question (`!ask` / `!btw`) — answer concisely and directly without using any tools. This exchange is ephemeral and will NOT be added to the main conversation history.]",
  ];
  if (sessionContext) {
    parts.push(`<current_session_context>\n${sessionContext}\n</current_session_context>`);
  }
  if (quotedContext?.trim()) {
    parts.push(quotedContext.trim());
  }
  parts.push(`Side question: ${question.trim()}`);
  return parts.join("\n\n");
}

/** A tool-free Copilot process in the manager that answers one `!ask`. */
export function buildSideQuestionWorkerSpec(options: {
  invocation: { command: string; prefixArgs: string[] };
  cwd: string;
  env: NodeJS.ProcessEnv;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  disableMcpServers: readonly string[];
  denyTools?: readonly string[];
  logLabel: string;
}): AcpWorkerSpec {
  return {
    command: options.invocation.command,
    prefixArgs: [...options.invocation.prefixArgs, "--available-tools="],
    cwd: options.cwd,
    env: Object.fromEntries(Object.entries(options.env).filter((e): e is [string, string] => typeof e[1] === "string")),
    allowAll: false,
    allowAllTools: false,
    autoApprovePermissions: false,
    mcpServers: [],
    restricted: true,
    disallowTempDir: true,
    noCustomInstructions: true,
    disableBuiltinMcps: true,
    disableMcpServers: options.disableMcpServers,
    denyTools: options.denyTools ?? DEFAULT_USER_DENY_TOOLS,
    initialModel: options.model,
    initialReasoningEffort: options.reasoningEffort,
    initialContextTier: "default",
    logLabel: options.logLabel,
  };
}

export function buildSideQuestionCliArgs(options: {
  prompt: string;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  disableMcpServers?: readonly string[];
  denyTools?: readonly string[];
}): string[] {
  const args: string[] = [
    "-p",
    options.prompt,
    "--silent",
    "--no-auto-update",
    "--available-tools=",
    "--disallow-temp-dir",
    "--no-custom-instructions",
    "--disable-builtin-mcps",
  ];
  for (const server of options.disableMcpServers ?? []) {
    const name = server.trim();
    if (name) {
      args.push("--disable-mcp-server", name);
    }
  }
  const denyTools = (options.denyTools ?? DEFAULT_USER_DENY_TOOLS)
    .map((t) => t.trim())
    .filter(Boolean);
  if (denyTools.length > 0) {
    args.push("--deny-tool", ...denyTools);
  }
  if (options.model?.trim()) {
    args.push("--model", options.model.trim());
  }
  if (options.reasoningEffort) {
    args.push("--reasoning-effort", options.reasoningEffort);
  }
  args.push("--context", "default");
  return args;
}
