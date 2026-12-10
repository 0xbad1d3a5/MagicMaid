# DiscordMCP

A lightweight, fast, standalone local stdio [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for the official **Discord Bot REST API v10**.

Built with TypeScript (ESM), `@modelcontextprotocol/sdk`, `zod`, and Node's built-in `fetch` — zero native dependencies, fast Windows startup, and sub-200 ms REST calls across all of your GitHub Copilot Projects.

> **Official Bot API only:** Always authenticate with a Discord **Bot token** from the Discord Developer Portal. Never extract or use a personal user token (self-botting violates Discord's Terms of Service).

---

## Exposed MCP Tools

| Tool | Description |
| --- | --- |
| `get_bot_info` | Verify bot authentication and return the bot's user ID and username. |
| `list_guilds` | List Discord servers (guilds) the bot belongs to (supports `limit`, `before`, `after`). |
| `list_channels` | List channels in a guild with readable channel types, parent category names, and optional `type` filter. |
| `open_dm` | Open or retrieve a Direct Message (DM) channel with a user (`user_id` or `DISCORD_DEFAULT_DM_USER_ID`), returning `channel_id` and recipient info. |
| `get_messages` | Read recent messages from a channel (`limit` 1–100, `before`/`after`/`around` pagination). Warns if Message Content Intent appears disabled. |
| `send_message` | Send a message (up to 2000 characters) to a channel, with optional `reply_to_message_id`. |
| `edit_message` | Edit one of the bot's own messages (up to 2000 characters). |
| `delete_message` | Delete a message (the bot's own message, or others if granted `Manage Messages`). |
| `add_reaction` | Add a Unicode emoji (e.g. `👍`) or custom emoji (`name:id` / `<:name:id>`) reaction to a message. |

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

This creates `C:\DiscordMCP\.env` (gitignored). The server resolves `.env` relative to `C:\DiscordMCP\dist\index.js` (not `process.cwd()`), so it works regardless of which repository or Project spawns the server.

### Option B — Windows User Environment Variable

```powershell
.\scripts\set-token.ps1 -UserEnv
```

Or copy `.env.example` to `.env` manually and fill in `DISCORD_BOT_TOKEN`.

**Token resolution order:**
1. `DISCORD_BOT_TOKEN` environment variable (takes precedence)
2. `C:\DiscordMCP\.env` fallback

---

## 3. Register Globally in GitHub Copilot

Register the server once globally so every Project and chat in the GitHub Copilot app can use it.

### Option A — Edit `%USERPROFILE%\.copilot\mcp-config.json`

Open `%USERPROFILE%\.copilot\mcp-config.json` (create it if it does not exist) and add a `discord` entry under `mcpServers`:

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

> If you prefer not to use `.env` or a Windows User env var, you may add `"env": { "DISCORD_BOT_TOKEN": "<your-bot-token>" }` inside the `"discord"` block instead.

### Option B — Via the GitHub Copilot App UI

1. Open **Customize → Installed** in the GitHub Copilot app.
2. Add/edit the global MCP server configuration with:
   - **Name:** `discord`
   - **Type:** `local` (stdio)
   - **Command:** `node`
   - **Args:** `C:\DiscordMCP\dist\index.js`
3. Reload or restart the MCP server if needed.

### Verify It Works

In any Copilot Project or chat, ask Copilot to:
1. Run `get_bot_info` — confirms your Bot token is loaded and valid.
2. Run `list_guilds` — lists your server(s) and their `guild_id`.
3. Run `list_channels` with that `guild_id` — lists channel IDs and categories.
4. Run `get_messages` with a `channel_id` — reads recent channel messages.

### Direct Messages (DMs)

To read or reply to DMs with your bot:
1. Find your Discord User ID (enable **User Settings → Advanced → Developer Mode**, right-click your profile, and choose **Copy User ID**).
2. Call `open_dm` with `user_id` (or set `DISCORD_DEFAULT_DM_USER_ID` in `.env` / environment variables so `open_dm` works without passing `user_id`).
3. Pass the returned `channel_id` directly to `get_messages`, `send_message`, `edit_message`, `delete_message`, or `add_reaction`.

> **Note:** Discord requires that the user and the bot share at least one mutual server and that the user allows Direct Messages from server members.

---

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `DISCORD_BOT_TOKEN` | Yes | *(none)* | Official Discord Bot token (env var or `.env`). |
| `DISCORD_DEFAULT_DM_USER_ID` | No | *(none)* | Optional default Discord user snowflake for `open_dm` when `user_id` is omitted. |
| `DISCORD_API_BASE_URL` | No | `https://discord.com/api/v10` | Override REST API base URL (useful for local testing). |
| `DISCORD_REQUEST_TIMEOUT_MS` | No | `15000` | Per-request HTTP timeout in milliseconds. |

---

## Development & Testing

```powershell
npm run build      # Compile TypeScript (src/ -> dist/)
npm run typecheck  # Type-check src/ and test/
npm test           # Run unit tests + end-to-end stdio MCP protocol tests
```
