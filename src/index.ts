#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, redactToken } from "./config.js";
import { DiscordClient } from "./discord.js";
import { createDiscordMcpServer } from "./server.js";

function logError(prefix: string, err: unknown): void {
  const detail = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`[discord-mcp] ${prefix}: ${redactToken(detail)}\n`);
}

async function main(): Promise<void> {
  const initialConfig = loadConfig();
  const client = new DiscordClient({
    tokenProvider: () => loadConfig().botToken,
    defaultDmUserIdProvider: () => loadConfig().defaultDmUserId,
    apiBaseUrl: initialConfig.apiBaseUrl,
    requestTimeoutMs: initialConfig.requestTimeoutMs,
    envFilePath: initialConfig.envFilePath,
  });

  const server = createDiscordMcpServer(client);
  const transport = new StdioServerTransport();

  await server.connect(transport);
}

main().catch((err) => {
  logError("Fatal error", err);
  process.exit(1);
});
