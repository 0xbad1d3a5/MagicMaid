# DiscordMCP

A lightweight, fast, standalone local [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for the official **Discord Bot REST API v10** and **Discord Gateway v10** — scoped strictly to **server channels** (no DM tools or DM intents).

Supports two run modes:
- **Shared Streamable HTTP (`dist/http.js`, recommended):** One local process on `127.0.0.1:3847` shared by all GitHub Copilot Projects, with a single live Discord Gateway v10 WebSocket listener that captures real-time guild messages and bot mentions in memory (plus lightweight gitignored `.data/events.json` persistence).
- **Local Stdio (`dist/index.js`):** On-demand per-client stdio MCP server exposing the 8 Discord REST tools.

Built with TypeScript (ESM), `@modelcontextprotocol/sdk`, `zod`, and Node's built-in `fetch` and `WebSocket` — zero native dependencies, fast Windows startup, and sub-200 ms REST calls.

> **Official Bot API only:** Always authenticate with a Discord **Bot token** from the Discord Developer Portal. Never extract or use a personal user token (self-botting violates Discord's Terms of Service).

---

## Exposed MCP Tools

### Server Channel REST Tools (Stdio & HTTP)

| Tool | Description |
| --- | --- |
| `get_bot_info` | Verify bot authentication and return the bot's user ID and username. |
| `list_guilds` | List Discord servers (guilds) the bot belongs to (supports `limit`, `before`, `after`). |
| `list_channels` | List channels in a guild with readable channel types, parent category names, and optional `type` filter. |
| `get_messages` | Read recent messages from a channel (`limit` 1–100, `before`/`after`/`around` pagination). Warns if Message Content Intent appears disabled. |
| `send_message` | Send a message (up to 2000 characters) to a channel, with optional `reply_to_message_id`. |
| `edit_message` | Edit one of the bot's own messages (up to 2000 characters). |
| `delete_message` | Delete a message (the bot's own message, or others if granted `Manage Messages`). |
| `add_reaction` | Add a Unicode emoji (e.g. `👍`) or custom emoji (`name:id` / `<:name:id>`) reaction to a message. |

### Shared Live Gateway Tools (HTTP Server)

| Tool | Description |
| --- | --- |
| `get_recent_events` | Read buffered real-time guild `MESSAGE_CREATE` events captured by the shared Gateway listener (supports `mentions_only`, `channel_id`, `guild_id`, `after_message_id`, `limit` 1–100, `include_bot`). |
| `get_gateway_status` | Return live Gateway connection state, bot identity, uptime, buffered event/mention counts, `last_event_at`, `reconnect_count`, and `last_error`. |

---

## 1. Create & Invite Your Discord Bot

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**.
2. Give it a name (e.g., `Copilot Discord Bot`) and click **Create**.
3. Open **Bot** in the left sidebar:
   - Click **Reset Token** (or **View Token**), copy the **Bot Token**, and keep it secret.
   - Scroll to **Privileged Gateway Intents**, turn **ON** **Message Content Intent**, and click **Save Changes**. *(Without this intent, Discord may return empty `content` strings on user messages.)*
4. Invite the bot to your server:
   - Open **OAuth2 → URL Generator** in the left sidebar.
   - Under **Scopes**, check **`bot`**.
   - Under **Bot Permissions**, check:
     - `View Channels`
     - `Read Message History`
     - `Send Messages`
     - `Add Reactions`
     - *(Optional)* `Manage Messages` if you want `delete_message` to delete non-bot messages.
   - Copy the **Generated URL**, open it in your browser, select your server, and click **Authorize**.
5. **Private channels:** If you want the bot to access a private channel, open that channel's **Edit Channel → Permissions**, add the bot (or its role), and allow **View Channel**, **Read Message History**, **Send Messages**, and **Add Reactions**.

---

## 2. Build & Store the Bot Token Securely

```powershell
cd C:\DiscordMCP
npm install
npm run build
```

Then store your Bot Token outside source control using **either** method:

### Option A — Local gitignored `.env` (Recommended)

Run the included helper script (masks input so the token never appears on screen or in PowerShell history, and restricts NTFS permissions on `.env` to your user):

```powershell
.\scripts\set-token.ps1
```

This creates `C:\DiscordMCP\.env` (gitignored). Both `dist/http.js` and `dist/index.js` resolve `.env` relative to the project root (not `process.cwd()`).

### Option B — Windows User Environment Variable

```powershell
.\scripts\set-token.ps1 -UserEnv
```

Or copy `.env.example` to `.env` manually and fill in `DISCORD_BOT_TOKEN`.

**Token resolution order:**
1. `DISCORD_BOT_TOKEN` environment variable (takes precedence)
2. `C:\DiscordMCP\.env` fallback

---

## 3. Run the Shared Streamable HTTP Server (Recommended)

The HTTP server binds strictly to `127.0.0.1:3847` by default, serves MCP at `http://127.0.0.1:3847/mcp` (supporting multiple concurrent Copilot sessions/Projects), exposes `GET http://127.0.0.1:3847/health`, and maintains a single Discord Gateway v10 WebSocket connection with server-channel intents (`GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT`).

### Start manually

```powershell
# Foreground (logs to stderr)
.\scripts\start-http.ps1
# or: npm run start:http

# Background (hidden process, logs in .data\http-stderr.log, waits for /health)
.\scripts\start-http.ps1 -Background
```

Check health at any time:

```powershell
Invoke-RestMethod http://127.0.0.1:3847/health
```

### Auto-start on Windows (Task Scheduler)

No secrets are stored in Task Scheduler arguments — the task runs `node.exe C:\DiscordMCP\dist\http.js` and reads `DISCORD_BOT_TOKEN` from `C:\DiscordMCP\.env` or your Windows User environment variables.

```powershell
# Run automatically at Windows user logon (no admin privileges required)
.\scripts\install-startup-task.ps1 -StartNow

# Or run unattended at Windows boot before logon (run from an elevated PowerShell)
.\scripts\install-startup-task.ps1 -Trigger Startup -StartNow

# Remove the scheduled task
.\scripts\uninstall-startup-task.ps1
```

---

## 4. Register Globally in GitHub Copilot

Register the server once globally so every Project and chat in the GitHub Copilot app can use it.

### Recommended — Shared Streamable HTTP (`type: "http"`)

Open `%USERPROFILE%\.copilot\mcp-config.json` (or configure via **Customize → Installed**) and add a `discord` entry under `mcpServers`:

```json
{
  "mcpServers": {
    "discord": {
      "type": "http",
      "url": "http://127.0.0.1:3847/mcp",
      "tools": ["*"]
    }
  }
}
```

### Alternative — On-Demand Local Stdio (`type: "local"`)

If you prefer not to keep the shared HTTP/Gateway process running (REST tools only, no live Gateway buffer):

```json
{
  "mcpServers": {
    "discord": {
      "type": "local",
      "command": "node",
      "args": ["C:\\DiscordMCP\\dist\\index.js"],
      "tools": ["*"]
    }
  }
}
```

### Verify It Works

In any Copilot Project or chat, ask Copilot to:
1. Run `get_gateway_status` (HTTP mode) — confirms the shared Gateway WebSocket is `connected`.
2. Run `get_bot_info` — confirms your Bot token is loaded and valid.
3. Run `list_guilds` and `list_channels` — discovers server and channel IDs.
4. Run `get_recent_events` (e.g. `mentions_only: true`) or `get_messages` — reads server channel messages.

---

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `DISCORD_BOT_TOKEN` | Yes | *(none)* | Official Discord Bot token (env var or `.env`). |
| `DISCORD_API_BASE_URL` | No | `https://discord.com/api/v10` | Override REST API base URL (useful for local testing). |
| `DISCORD_REQUEST_TIMEOUT_MS` | No | `15000` | Per-request HTTP timeout in milliseconds. |
| `DISCORD_MCP_HOST` | No | `127.0.0.1` | Bind host for the Streamable HTTP server (`dist/http.js`). |
| `DISCORD_MCP_PORT` | No | `3847` | Bind port for the Streamable HTTP server (`dist/http.js`). |
| `DISCORD_GATEWAY_ENABLED` | No | `true` | Set `false` to disable the Gateway WebSocket listener in HTTP mode. |
| `DISCORD_GATEWAY_URL` | No | *(via `/gateway/bot`)* | Override Discord Gateway WebSocket URL (useful for local testing). |
| `DISCORD_EVENT_BUFFER_SIZE` | No | `500` | Maximum number of guild messages retained in the ring buffer. |
| `DISCORD_EVENT_STORE_PATH` | No | `.data/events.json` | Path for debounced event buffer persistence (set `none` or empty to disable). |

---

## Development & Testing

```powershell
npm run build      # Compile TypeScript (src/ -> dist/)
npm run typecheck  # Type-check src/ and test/
npm run start:http # Run shared Streamable HTTP + Gateway server
npm test           # Run unit tests + stdio & concurrent HTTP/Gateway E2E tests
```
