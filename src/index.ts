#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, redactToken } from "./core/config.js";
import { DiscordClient } from "./discord/rest-client.js";
import { createDiscordMcpServer } from "./mcp/server.js";

function logError(prefix: string, err: unknown): void {
  const detail = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`[magic-maid] ${prefix}: ${redactToken(detail)}\n`);
}

async function main(): Promise<void> {
  const initialConfig = loadConfig();
  const client = new DiscordClient({
    tokenProvider: () => loadConfig().botToken,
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
