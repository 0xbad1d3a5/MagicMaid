import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_DISCORD_API_BASE_URL,
  DEFAULT_REQUEST_TIMEOUT_MS,
  loadConfig,
  parseEnvFile,
  redactToken,
} from "../dist/config.js";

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
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-mcp-cfg-"));
    try {
      const envFile = path.join(tmpDir, ".env");
      writeFileSync(
        envFile,
        "DISCORD_BOT_TOKEN=dotenv-token-1234567890\nDISCORD_API_BASE_URL=https://dotenv.test/v10/\nDISCORD_DEFAULT_DM_USER_ID=777777777777777777\n",
        "utf8",
      );

      const config = loadConfig({
        env: {
          DISCORD_BOT_TOKEN: "Bot env-token-9876543210",
          DISCORD_REQUEST_TIMEOUT_MS: "8000",
          DISCORD_DEFAULT_DM_USER_ID: "888888888888888888",
        },
        envFilePath: envFile,
      });

      assert.equal(config.botToken, "env-token-9876543210");
      assert.equal(config.tokenSource, "env");
      assert.equal(config.apiBaseUrl, "https://dotenv.test/v10");
      assert.equal(config.requestTimeoutMs, 8000);
      assert.equal(config.defaultDmUserId, "888888888888888888");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to .env file when env var is unset and ignores placeholders", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-mcp-cfg-"));
    try {
      const envFile = path.join(tmpDir, ".env");
      writeFileSync(envFile, "DISCORD_BOT_TOKEN=your_discord_bot_token_here\n", "utf8");

      const placeholderCfg = loadConfig({ env: {}, envFilePath: envFile });
      assert.equal(placeholderCfg.botToken, undefined);
      assert.equal(placeholderCfg.tokenSource, "missing");
      assert.equal(placeholderCfg.apiBaseUrl, DEFAULT_DISCORD_API_BASE_URL);
      assert.equal(placeholderCfg.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
      assert.equal(placeholderCfg.defaultDmUserId, undefined);

      writeFileSync(
        envFile,
        "DISCORD_BOT_TOKEN=real-secret-token-value\nDISCORD_DEFAULT_DM_USER_ID=777777777777777777\n",
        "utf8",
      );
      const validCfg = loadConfig({ env: {}, envFilePath: envFile });
      assert.equal(validCfg.botToken, "real-secret-token-value");
      assert.equal(validCfg.tokenSource, "dotenv");
      assert.equal(validCfg.defaultDmUserId, "777777777777777777");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("redactToken", () => {
  it("redacts explicit token values and Bot header tokens", () => {
    const secret = "MTIzNDU2Nzg5MDEyMzQ1Njc4.GhIjKl.MnOpQrStUvWxYz0123456789";
    const msg = `Failed request with Authorization: Bot ${secret} and raw ${secret}`;
    const sanitized = redactToken(msg, secret);
    assert.equal(sanitized.includes(secret), false);
    assert.match(sanitized, /\[REDACTED\]/);
  });
});
