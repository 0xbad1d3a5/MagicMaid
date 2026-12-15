import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_DISCORD_API_BASE_URL,
  DEFAULT_EVENT_BUFFER_SIZE,
  DEFAULT_HTTP_HOST,
  DEFAULT_HTTP_PORT,
  DEFAULT_REQUEST_TIMEOUT_MS,
  loadConfig,
  parseEnvFile,
  redactToken,
} from "../dist/config.js";
import {
  getProjectRoot,
  resolveAssetsPath,
  resolveDistEntrypoint,
  resolvePythonHelperPath,
} from "../dist/paths.js";

describe("parseEnvFile", () => {
  it("parses comments, quotes, export prefix, inline comments, and CRLF", () => {
    const raw = [
      "# comment line",
      "",
      "DISCORD_BOT_TOKEN=abc.def.ghi # trailing comment",
      'export DISCORD_API_BASE_URL="https://example.test/api/v10/"',
      "DISCORD_REQUEST_TIMEOUT_MS='5000'",
      "INVALID LINE WITHOUT EQUALS",
    ].join("\r\n");

    const parsed = parseEnvFile(raw);
    assert.equal(parsed.DISCORD_BOT_TOKEN, "abc.def.ghi");
    assert.equal(parsed.DISCORD_API_BASE_URL, "https://example.test/api/v10/");
    assert.equal(parsed.DISCORD_REQUEST_TIMEOUT_MS, "5000");
  });
});

describe("loadConfig", () => {
  it("prefers environment variables over .env file", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magic-maid-cfg-"));
    try {
      const envFile = path.join(tmpDir, ".env");
      writeFileSync(
        envFile,
        "DISCORD_BOT_TOKEN=dotenv-token-1234567890\nDISCORD_API_BASE_URL=https://dotenv.test/v10/\n",
        "utf8",
      );

      const config = loadConfig({
        env: {
          DISCORD_BOT_TOKEN: "Bot env-token-9876543210",
          DISCORD_REQUEST_TIMEOUT_MS: "8000",
        },
        envFilePath: envFile,
      });

      assert.equal(config.botToken, "env-token-9876543210");
      assert.equal(config.tokenSource, "env");
      assert.equal(config.apiBaseUrl, "https://dotenv.test/v10");
      assert.equal(config.requestTimeoutMs, 8000);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to .env file when env var is unset and ignores placeholders", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magic-maid-cfg-"));
    try {
      const envFile = path.join(tmpDir, ".env");
      writeFileSync(envFile, "DISCORD_BOT_TOKEN=your_discord_bot_token_here\n", "utf8");

      const placeholderCfg = loadConfig({ env: {}, envFilePath: envFile });
      assert.equal(placeholderCfg.botToken, undefined);
      assert.equal(placeholderCfg.tokenSource, "missing");
      assert.equal(placeholderCfg.apiBaseUrl, DEFAULT_DISCORD_API_BASE_URL);
      assert.equal(placeholderCfg.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);

      writeFileSync(envFile, "DISCORD_BOT_TOKEN=real-secret-token-value\n", "utf8");
      const validCfg = loadConfig({ env: {}, envFilePath: envFile });
      assert.equal(validCfg.botToken, "real-secret-token-value");
      assert.equal(validCfg.tokenSource, "dotenv");
      assert.equal(validCfg.httpHost, DEFAULT_HTTP_HOST);
      assert.equal(validCfg.httpPort, DEFAULT_HTTP_PORT);
      assert.equal(validCfg.gatewayEnabled, true);
      assert.equal(validCfg.eventBufferSize, DEFAULT_EVENT_BUFFER_SIZE);
      assert.ok(validCfg.eventStorePath?.endsWith(path.join(".data", "events.json")));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("parses HTTP server and Gateway configuration overrides", () => {
    const cfg = loadConfig({
      env: {
        DISCORD_BOT_TOKEN: "test-token-123456",
        DISCORD_MCP_HOST: "127.0.0.1",
        DISCORD_MCP_PORT: "4123",
        DISCORD_GATEWAY_ENABLED: "false",
        DISCORD_GATEWAY_URL: "ws://127.0.0.1:9999/gw",
        DISCORD_EVENT_BUFFER_SIZE: "250",
        DISCORD_EVENT_STORE_PATH: "none",
        DISCORD_ENV_FILE: "",
      },
    });

    assert.equal(cfg.httpHost, "127.0.0.1");
    assert.equal(cfg.httpPort, 4123);
    assert.equal(cfg.gatewayEnabled, false);
    assert.equal(cfg.gatewayUrl, "ws://127.0.0.1:9999/gw");
    assert.equal(cfg.eventBufferSize, 250);
    assert.equal(cfg.eventStorePath, null);
    assert.equal(cfg.copilotBridge.enabled, false);
    assert.equal(cfg.copilotBridge.mode, "acp");
    assert.deepEqual(cfg.copilotBridge.allowedUserIds, []);
    assert.equal(cfg.copilotBridge.mentionsOnly, true);
    assert.equal(cfg.copilotBridge.reasoningEffort, undefined);
    assert.equal(cfg.copilotBridge.contextTier, undefined);
    assert.equal(cfg.copilotBridge.allowAll, false);
    assert.equal(cfg.copilotBridge.allowAllTools, true);
    assert.equal(cfg.copilotBridge.timeoutMs, 0);
    assert.equal(cfg.copilotBridge.progressIntervalMs, 5_000);
  });

  it("parses user roles, admin IDs, and fails closed to restricted user role when roles are configured", () => {
    const cfg = loadConfig({
      env: {
        DISCORD_ENV_FILE: "",
        COPILOT_BRIDGE_ENABLED: "true",
        COPILOT_BRIDGE_USER_ROLES: "111111111111111111:admin,222222222222222222:user,333333333333333333:superadmin",
        COPILOT_BRIDGE_ALLOWED_USER_IDS: "111111111111111111,222222222222222222,444444444444444444",
      },
    });
    assert.deepEqual(cfg.copilotBridge.userRoles, {
      "111111111111111111": "admin",
      "222222222222222222": "user",
      "444444444444444444": "user",
    });
    assert.equal("333333333333333333" in (cfg.copilotBridge.userRoles ?? {}), false);
    assert.deepEqual(cfg.copilotBridge.allowedUserIds.sort(), [
      "111111111111111111",
      "222222222222222222",
      "444444444444444444",
    ]);

    const jsonCfg = loadConfig({
      env: {
        DISCORD_ENV_FILE: "",
        COPILOT_BRIDGE_USER_ROLES: '{"111111111111111111":"admin","222222222222222222":"user"}',
        COPILOT_BRIDGE_USER_AVAILABLE_TOOLS: "sql",
        COPILOT_BRIDGE_USER_DENY_TOOLS: "shell,write,read",
        COPILOT_BRIDGE_USER_DISABLED_MCPS: "computer-use,browser-use,discord",
      },
    });
    assert.deepEqual(jsonCfg.copilotBridge.userRoles, {
      "111111111111111111": "admin",
      "222222222222222222": "user",
    });
    assert.deepEqual(jsonCfg.copilotBridge.userAvailableTools, ["sql"]);
    assert.deepEqual(jsonCfg.copilotBridge.userDenyTools, ["shell", "write", "read"]);
    assert.deepEqual(jsonCfg.copilotBridge.userDisabledMcps, ["computer-use", "browser-use", "discord"]);
  });

  it("parses COPILOT_BRIDGE_* configuration overrides", () => {
    const cfg = loadConfig({
      env: {
        DISCORD_ENV_FILE: "",
        COPILOT_BRIDGE_ENABLED: "true",
        COPILOT_BRIDGE_MODE: "cli",
        COPILOT_BRIDGE_ALLOWED_USER_IDS: "111111111111111111, 222222222222222222",
        COPILOT_BRIDGE_CHANNEL_IDS: "333333333333333333",
        COPILOT_BRIDGE_MENTIONS_ONLY: "false",
        COPILOT_BRIDGE_SESSION_ID: "custom-session-uuid",
        COPILOT_BRIDGE_MODEL: "gpt-5",
        COPILOT_BRIDGE_REASONING_EFFORT: "XHIGH",
        COPILOT_BRIDGE_CONTEXT_TIER: "long_context",
        COPILOT_BRIDGE_ALLOW_ALL: "true",
        COPILOT_BRIDGE_ALLOW_ALL_TOOLS: "false",
        COPILOT_BRIDGE_TIMEOUT_MS: "60000",
        COPILOT_BRIDGE_PROGRESS_INTERVAL_MS: "0",
      },
    });

    assert.equal(cfg.copilotBridge.enabled, true);
    assert.equal(cfg.copilotBridge.mode, "cli");
    assert.deepEqual(cfg.copilotBridge.allowedUserIds, [
      "111111111111111111",
      "222222222222222222",
    ]);
    assert.deepEqual(cfg.copilotBridge.channelIds, ["333333333333333333"]);
    assert.equal(cfg.copilotBridge.mentionsOnly, false);
    assert.equal(cfg.copilotBridge.sessionId, "custom-session-uuid");
    assert.equal(cfg.copilotBridge.model, "gpt-5");
    assert.equal(cfg.copilotBridge.reasoningEffort, "xhigh");
    assert.equal(cfg.copilotBridge.contextTier, "long_context");
    assert.equal(cfg.copilotBridge.allowAll, true);
    assert.equal(cfg.copilotBridge.allowAllTools, false);
    assert.equal(cfg.copilotBridge.timeoutMs, 60_000);
    assert.equal(cfg.copilotBridge.progressIntervalMs, 0);

    const invalidCfg = loadConfig({
      env: {
        DISCORD_ENV_FILE: "",
        COPILOT_BRIDGE_REASONING_EFFORT: "turbo",
        COPILOT_BRIDGE_CONTEXT_TIER: "infinite",
      },
    });
    assert.equal(invalidCfg.copilotBridge.reasoningEffort, undefined);
    assert.equal(invalidCfg.copilotBridge.contextTier, undefined);
  });
});

describe("redactToken", () => {
  it("redacts explicit token values, Bot header tokens, and GitHub fine-grained PATs", () => {
    const secret = "MTIzNDU2Nzg5MDEyMzQ1Njc4.GhIjKl.MnOpQrStUvWxYz0123456789";
    const fakePat = "github_pat_11ABCDEFG0123456789_xyz9876543210abcdef";
    const msg = `Failed request with Authorization: Bot ${secret} and raw ${secret} and ${fakePat}`;
    const sanitized = redactToken(msg, secret);
    assert.equal(sanitized.includes(secret), false);
    assert.equal(sanitized.includes(fakePat), false);
    assert.match(sanitized, /\[REDACTED\]/);
    assert.match(sanitized, /\[REDACTED_GITHUB_PAT\]/);
  });
});

describe("paths", () => {
  it("resolves repository root, dist entrypoints, assets, and python helpers independent of folder depth", () => {
    const root = getProjectRoot();
    assert.equal(existsSync(path.join(root, "package.json")), true);
    assert.equal(existsSync(resolveDistEntrypoint("sandbox-mcp.js")), true);
    assert.equal(existsSync(resolveAssetsPath("emojis")), true);
    assert.equal(existsSync(resolvePythonHelperPath("render-table.py")), true);
  });
});
