import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { formatAvailableModelsList } from "../dist/models/model-controller.js";
import {
  CopilotUsageWorker,
  computeMonthlyProjection,
  renderCopilotUsageChart,
} from "../dist/dashboard/copilot-usage.js";
import { DiscordApiError, type DiscordEmbed, type MessageSummary } from "../dist/discord/rest-client.js";
import type { DiscordEventRecord } from "../dist/discord/events.js";
import {
  formatModelBadge,
  syncAppEmojis,
} from "../dist/models/model-badges.js";
import {
  computeLockdownOverwrites,
  StatusDashboard,
  type StatusDashboardDiscordClient,
  type StatusDashboardOptions,
} from "../dist/dashboard/status-dashboard.js";
import { CardMessages, compareIds, type CardMessage } from "../dist/dashboard/card-messages.js";
import { formatCreditsColumn } from "../dist/dashboard/cards/bars.js";
import { ageIcon, formatAge } from "../dist/dashboard/cards/users-cards.js";
import { readSessionContexts } from "../dist/dashboard/session-context.js";
import { within } from "./support/timing.ts";

const GUILD_ID = "300000000000000001";
const STATUS_CH = "1582152000000000040";
const BOT_ID = "1580397000000000002";
const USER_ID = "200000000000000002";

const titleOf = ({ description }: DiscordEmbed) => /^# (.*)/.exec(description ?? "")?.[1];

/** The card below a title. */
function cardOf(embeds: readonly DiscordEmbed[] | undefined, title: string): DiscordEmbed {
  const card = embeds?.[embeds.findIndex((embed) => titleOf(embed)?.startsWith(title)) + 1];
  assert.ok(card && titleOf(embeds![embeds!.indexOf(card) - 1] ?? {})?.startsWith(title), `no card called ${title}`);
  return card;
}

/** The cards of all messages, from top to bottom. */
const allCards = async (dashboard: StatusDashboard) => (await dashboard.buildMessages()).flatMap(({ embeds }) => embeds);

const chartOf = (messages: readonly CardMessage[]) => messages.at(-1)!.image?.data.toString();

/** Everyone's own card. */
const peopleOf = (embeds: readonly DiscordEmbed[] | undefined) => (embeds ?? []).filter(({ description }) => /^\S+ <@\d+>/.test(description ?? ""));

describe("Teto's share of the quota", () => {
  const now = new Date("2026-01-11T00:00:00.000Z");
  const quota = {
    ok: true as const, plan: "enterprise", sku: null, resetDate: "2026-02-01", resetDateUtc: "2026-02-01T00:00:00.000Z",
    tokenBasedBilling: true, unlimited: false, entitlement: 1_000_000, creditsUsed: 60_000, remaining: 940_000,
    percentRemaining: 94, overageCount: 0, overagePermitted: true,
  };
  const local = (teto: number[]) => ({
    dailyMonth: [{ date: "2026-01-05", aiCredits: 80_000, apiCalls: 10 }],
    byUserMonth: Object.fromEntries(teto.map((aiCredits, i) => [String(i), { aiCredits, apiCalls: 1 }])),
    bySessionMonth: {},
  });

  it("follows what GitHub counted and never exceeds the total", () => {
    const teto = (used: number[]) => computeMonthlyProjection({ quota, local: local(used) }, now)!.tetoUsed;
    assert.equal(teto([30_000, 10_000]), 30_000, "half of the local records is half of GitHub's number");
    assert.equal(teto([90_000]), 60_000);
    assert.equal(teto([]), 0);
    assert.equal(computeMonthlyProjection({ quota, local: null }, now)!.tetoUsed, null, "unknown without local records");
  });

  it("only puts a price on AI credits", () => {
    assert.equal(computeMonthlyProjection({ quota, local: null }, now)!.usdPerUnit, 0.01);
    assert.equal(computeMonthlyProjection({ quota: { ...quota, tokenBasedBilling: false }, local: null }, now)!.usdPerUnit, null);
  });
});

describe("Thread activity label", () => {
  it("stays short and rounds down", () => {
    const now = Date.parse("2026-01-10T00:00:00.000Z");
    const ago = (minutes: number) => formatAge(new Date(now - minutes * 60_000).toISOString(), now);
    assert.deepEqual([-1, 0.5, 1, 59.9, 60, 1_439, 1_440, 9 * 1_440].map(ago), ["now", "now", "1m", "59m", "1h", "23h", "1d", "9d"]);
    assert.equal(formatAge("not a date", now), "?");

    const icons = new Map(readdirSync("assets/emojis").map((file) => [path.parse(file).name, path.parse(file).name]));
    const icon = (minutes: number, isRunning = false) => ageIcon(new Date(now - minutes * 60_000).toISOString(), isRunning, icons, now);
    const hour = 60;
    const day = 24 * hour;
    assert.deepEqual([0, 9, 10, 19, 29, 30, 59].map((minutes) => icon(minutes)), ["age_5m", "age_5m", "age_10m", "age_15m", "age_20m", "age_30m", "age_45m"]);
    assert.deepEqual([0, 10, 29, 30, hour].map((minutes) => icon(minutes, true)), ["warm_5m", "warm_10m", "warm_20m", "age_30m", "age_1h"]);
    assert.deepEqual([hour, day - 1, day, 10 * day - 1, 10 * day].map((minutes) => icon(minutes)), ["age_1h", "age_23h", "age_1d", "age_9d", "age_old"]);
    for (let minutes = 0; minutes < 12 * day; minutes++) assert.ok(icon(minutes) && icon(minutes, true), `${minutes} minutes has an icon`);
    assert.equal(ageIcon(new Date(now).toISOString(), true, new Map(), now), null);
  });
});

describe("StatusDashboard (locked #status channel + live updating embed)", () => {
  it("computes lockdown overwrites preserving VIEW_CHANNEL while denying send/react/threads for users and allowing bot", () => {
    const existing = [
      { id: GUILD_ID, type: 0, allow: "0", deny: "1024" },
      { id: USER_ID, type: 1, allow: "1024", deny: "0" },
      { id: BOT_ID, type: 1, allow: "1024", deny: "0" },
    ];
    const locked = computeLockdownOverwrites(existing, GUILD_ID, BOT_ID);

    const everyone = locked.find((o) => o.id === GUILD_ID)!;
    const user = locked.find((o) => o.id === USER_ID)!;
    const bot = locked.find((o) => o.id === BOT_ID)!;

    // @everyone still denied VIEW_CHANNEL (1024) AND denied SEND_MESSAGES (2048)
    assert.ok((BigInt(everyone.deny) & (1n << 10n)) !== 0n);
    assert.ok((BigInt(everyone.deny) & (1n << 11n)) !== 0n);

    // User keeps VIEW_CHANNEL (1024) but is denied SEND_MESSAGES (2048), reactions, and threads
    assert.ok((BigInt(user.allow) & (1n << 10n)) !== 0n);
    assert.ok((BigInt(user.deny) & (1n << 11n)) !== 0n);
    assert.ok((BigInt(user.deny) & (1n << 35n)) !== 0n);

    // Bot is allowed VIEW_CHANNEL, SEND_MESSAGES, MANAGE_MESSAGES, EMBED_LINKS, READ_MESSAGE_HISTORY
    assert.ok((BigInt(bot.allow) & (1n << 10n)) !== 0n);
    assert.ok((BigInt(bot.allow) & (1n << 11n)) !== 0n);
    assert.ok((BigInt(bot.allow) & (1n << 13n)) !== 0n);
    assert.ok((BigInt(bot.allow) & (1n << 14n)) !== 0n);
    assert.equal(bot.deny, "0");
  });

  it("locks down channel, sweeps stray messages, posts & edits live status embed in place, and auto-deletes new messages & threads", async (t) => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magic-maid-status-"));
    try {
      const bannerImg = path.join(tmpDir, "banner.png");
      const bannerTxt = path.join(tmpDir, "lyrics.txt");
      writeFileSync(bannerImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      writeFileSync(bannerTxt, "Magic Maid Lyrics", "utf8");

      let seq = 1;
      let busy = false;
      const sent: Array<{
        id: string;
        content: string;
        embeds?: DiscordEmbed[];
        files?: string[];
        silent?: boolean;
      }> = [];
      const edited: Array<{ id: string; embeds?: DiscordEmbed[]; files?: string[]; replaceAttachments?: boolean }> = [];
      const deletedMsgs: string[] = [];
      const deletedChannels: string[] = [];
      let updatedOverwritesCount = 0;
      let dashRef: StatusDashboard | null = null;

      const client: StatusDashboardDiscordClient = {
        getChannel: async () => ({
          id: STATUS_CH,
          guild_id: GUILD_ID,
          name: "status",
          type: 0,
          permission_overwrites: [
            { id: GUILD_ID, type: 0, allow: "0", deny: "1024" },
            { id: USER_ID, type: 1, allow: "1024", deny: "0" },
          ],
        }),
        updateChannel: async (_id, opts) => {
          updatedOverwritesCount = opts.permissionOverwrites?.length ?? 0;
          return { id: STATUS_CH, guild_id: GUILD_ID, name: "status", type: 0 };
        },
        getMessages: async () => ({
          channel_id: STATUS_CH,
          count: 2,
          messages: [
            {
              id: "1582152000000000060",
              channel_id: STATUS_CH,
              author: { id: "200000000000000001", username: "owner_user", global_name: "Owner", bot: false },
              content: "can you see this chat",
              timestamp: new Date().toISOString(),
              edited_timestamp: null,
              reply_to_message_id: null,
              attachments: [],
              embed_count: 0,
              reactions: [],
            },
            {
              id: "1582152000000000000",
              channel_id: STATUS_CH,
              author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
              content: "Yes!",
              timestamp: new Date().toISOString(),
              edited_timestamp: null,
              reply_to_message_id: null,
              attachments: [],
              embed_count: 0,
              reactions: [],
            },
          ],
        }),
        sendMessage: async (_ch, content, opts) => {
          const id = `98000000000000000${seq++}`;
          sent.push({
            id,
            content,
            embeds: opts?.embeds,
            files: opts?.files?.map((f) => f.filename),
            silent: opts?.silent,
          });
          // Simulate Discord Gateway emitting MESSAGE_CREATE BEFORE REST sendMessage resolves!
          if (dashRef) {
            dashRef.handleMessageCreate({
              guild_id: GUILD_ID,
              channel_id: STATUS_CH,
              id,
              author: { id: BOT_ID, username: "Teto", global_name: null, bot: true },
              content,
              timestamp: new Date().toISOString(),
              reply_to_message_id: null,
              mentions_bot: false,
              attachments: [],
              embed_count: opts?.embeds?.length ?? 0,
            });
          }
          const hasChartFile = Boolean(opts?.files?.some((f) => f.filename === "copilot-usage.png"));
          return {
            id,
            channel_id: STATUS_CH,
            author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
            content,
            timestamp: new Date().toISOString(),
            edited_timestamp: null,
            reply_to_message_id: null,
            attachments: [],
            embed_count: opts?.embeds?.length ?? 0,
            embed_image_urls: hasChartFile
              ? ["https://cdn.discordapp.com/attachments/1582152000000000040/999/copilot-usage.png"]
              : [],
            reactions: [],
          };
        },
        editMessage: async (_ch, messageId, _content, opts) => {
          edited.push({
            id: messageId,
            embeds: opts?.embeds,
            files: opts?.files?.map((f) => f.filename),
            replaceAttachments: opts?.replaceAttachments,
          });
          return {
            id: messageId,
            channel_id: STATUS_CH,
            author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
            content: "",
            timestamp: new Date().toISOString(),
            edited_timestamp: new Date().toISOString(),
            reply_to_message_id: null,
            attachments: [],
            embed_count: opts?.embeds?.length ?? 0,
            embed_image_urls: opts?.embeds
              ?.map((e) => e.image?.url)
              .filter((u): u is string => Boolean(u)) ?? [],
            reactions: [],
          };
        },
        deleteMessage: async (_ch, messageId) => {
          deletedMsgs.push(messageId);
          return { deleted: true as const, channel_id: STATUS_CH, message_id: messageId };
        },
        deleteChannel: async (chId) => {
          deletedChannels.push(chId);
          return { deleted: true as const, channel_id: chId };
        },
      };

      const mockFetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes(":3848/health")) {
          return new Response(
            JSON.stringify({
              status: "ok",
              pid: 36680,
              uptime_seconds: 120,
              worker_count: 2,
              connected_workers: 2,
              running_turns: busy ? 1 : 0,
              pending_turns: 0,
              workers: [],
            }),
            { status: 200 },
          );
        }
        if (url.includes(":8765/health")) {
          return new Response(
            JSON.stringify({ status: "ok", model: "Qwen/Qwen3-ASR-0.6B", vram_allocated_mb: 1514.7 }),
            { status: 200 },
          );
        }
        if (url.includes(":3950/api/ping")) {
          return new Response(JSON.stringify({ service: "elvenreader-server", version: "0.2.0" }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({ upstream_running: [], scheduler: { active: [], queued: [] } }),
          { status: 200 },
        );
      }) as typeof fetch;

      const bySessionMonth: Record<string, number> = {};
      const options: StatusDashboardOptions = {
        channelId: STATUS_CH,
        stateFilePath: path.join(tmpDir, "status-dashboard.json"),
        refreshIntervalMs: 60_000,
        client,
        acpDaemonUrl: "http://127.0.0.1:3848",
        asrHealthUrl: "http://127.0.0.1:8765/health",
        elvenreaderPingUrl: "http://127.0.0.1:3950/api/ping",
        gpuQueueStatusUrl: "http://192.0.2.4:7777/queue/api/status",
        bannerFilePaths: [bannerImg],
        bannerTextFilePath: bannerTxt,
        contextProvider: async () => new Map(),
        usageProvider: async (sessions) => ({
          quota: {
            ok: true,
            plan: "enterprise",
            sku: "copilot_enterprise_seat_multi_quota",
            resetDate: "2027-01-01",
            resetDateUtc: "2027-01-01T00:00:00.000Z",
            tokenBasedBilling: true,
            unlimited: false,
            entitlement: 1_000_000,
            creditsUsed: 156_000,
            remaining: 844_000,
            percentRemaining: 84.4,
            overageCount: 0,
            overagePermitted: true,
          },
          local: {
            dailyMonth: [
              { date: "2026-12-10", aiCredits: 38_000, apiCalls: 1700 },
              { date: "2026-12-11", aiCredits: 26_000, apiCalls: 1400 },
              { date: "2026-12-12", aiCredits: 15_000, apiCalls: 800 },
              { date: "2026-12-13", aiCredits: 20_000, apiCalls: 900 },
              { date: "2026-12-14", aiCredits: 18_000, apiCalls: 1100 },
            ],
            byUserMonth: {
              "200000000000000001": { aiCredits: sessions["200000000000000001"]?.includes("reset-chat") ? 82_000 : 1, apiCalls: 4000 },
            },
            bySessionMonth,
          },
        }),
        usageChartRenderer: async () => ({ png: Buffer.from("current"), outdatedPng: Buffer.from("outdated") }),
        modelsProvider: async () => {
          return [
            { id: "claude-opus-5.5", type: "chat", picker: true, efforts: ["max", "low"] },
            { id: "grok-4.7", type: "chat", picker: true, efforts: ["none", "low"] },
            { id: "gpt-4o", type: "chat", picker: false },
            { id: "gpt-image-2.5-flare", type: "image", picker: false },
          ];
        },
        fetchFn: mockFetch,
        providers: {
          getHttpUptimeSeconds: () => 95,
          getActiveMcpSessions: () => 3,
          getGatewayStatus: () => ({
            state: "connected",
            connected: true,
            bot_user: { id: BOT_ID, username: "Teto", global_name: null },
            uptime_seconds: 94,
            buffered_events: 100,
            buffered_mentions: 10,
            last_event_at: new Date().toISOString(),
            reconnect_count: 0,
            last_error: null,
          }),
          getBridgeStatus: () => ({
            enabled: true,
            acp_daemon: { url: "http://127.0.0.1:3848" },
            acp_connected: true,
            acp_pid: 28012,
            session_id: "aaaaaaaa-0000-4000-8000-000000000001",
            model: "gemini-4-neon",
            reasoning_effort: "high",
            context_tier: "long_context",
            allow_all: true,
            available_models: ["claude-opus-5.5", "auto"],
            busy,
            queue_length: 0,
            processed_count: 5,
            last_run_at: new Date().toISOString(),
            last_error: null,
            mentions_only: true,
            allowed_user_count: 1,
            users: [
              {
                user_id: "200000000000000001",
                role: "admin",
                session_id: "aaaaaaaa-0000-4000-8000-000000000001",
                model: "gemini-4-neon",
                reasoning_effort: "high",
                context_tier: "long_context",
                acp_connected: true,
                acp_pid: 28012,
                busy,
                queue_length: 0,
                processed_count: 5,
                last_run_at: new Date().toISOString(),
                last_error: null,
                model_outage: null,
              },
            ],
          }),
          getSessionsByUser: () => ({ "200000000000000001": ["reset-chat"] }),
          getThreadSessions: () => [
            {
              thread_id: "1581926000000000087",
              guild_id: GUILD_ID,
              parent_channel_id: "1581922000000000065",
              owner_user_id: "200000000000000001",
              session_id: "cccccccc-0000-4000-8000-000000000003",
              name: "⚲ ElvenReader",
              type: 11,
              archived: false,
              pinned: true,
              created_at: new Date().toISOString(),
              last_used_at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
            },
          ],
          getThreadRuntimeStatus: () => ({ connected: true, pid: 1111, busy: false, queue_length: 0 }),
          getVoiceStatus: () => ({
            enabled: true,
            connected_guilds: 0,
            asr_model: "Qwen/Qwen3-ASR-0.6B",
            tts_model: "voxcpm",
            tts_voice: "your-voice-id",
            debug_dir: tmpDir,
            recent_recordings: 0,
            sessions: [],
          }),
        },
      };
      const dash = new StatusDashboard(options);
      dashRef = dash;

      await dash.start();

      // 1. Locked down channel, swept both old messages, posted banner stack (image + lyrics) ABOVE the status embed
      assert.equal(updatedOverwritesCount, 3);
      assert.deepEqual(deletedMsgs, ["1582152000000000060", "1582152000000000000"]);
      assert.equal(sent.length, 6);
      assert.deepEqual(sent[0].files, ["banner.png"]);
      assert.equal(sent[0].silent, true);
      assert.equal(sent[1].content, "Magic Maid Lyrics");
      assert.equal(sent[1].silent, true);
      const [overview, modelsMsg, usersMsg, usageMsg] = sent.slice(2);
      const titles = sent.slice(2).map((message) => (message.embeds ?? []).map(titleOf));
      assert.deepEqual(titles, [["✦ MagicMaid Status", undefined], ["Available Models (4)", undefined], ["Users & Threads", undefined], ["Usage & Quota", undefined]]);
      assert.ok(sent.every((message) => message.silent));
      const embeds = sent.slice(2).flatMap((message) => message.embeds ?? []);
      const status = cardOf(embeds, "✦ MagicMaid Status");
      const [person] = peopleOf(embeds);
      assert.match(status.description ?? "", /All Systems Operational/);
      assert.match(status.fields?.[0]?.value ?? "", /up `1m 35s`/);
      assert.doesNotMatch(status.fields?.[0]?.value ?? "", /PID /);
      assert.equal(status.fields?.[1]?.name, "Voice Services");
      assert.match(status.fields?.[1]?.value ?? "", /Voice Channel:/);
      assert.match(status.fields?.[1]?.value ?? "", /Local ASR:/);
      assert.match(status.fields?.[1]?.value ?? "", /Local TTS:/);
      assert.doesNotMatch(status.fields?.[1]?.value ?? "", /GPU server:/);
      assert.equal(status.fields?.[2]?.name, "GPU Services");
      assert.match(status.fields?.[2]?.value ?? "", /GPU server:/);
      assert.match(person.description ?? "", /82\.0k ＡＩ\u200aℂ/);
      // The configured model isn't in Copilot's list: warning sits right after the model badge.
      assert.match(person.description ?? "", / ⚠️ · `82\.0k ＡＩ\u200aℂ`/);
      assert.doesNotMatch(person.description ?? "", /outage/);
      assert.match(person.description ?? "", /🟢 <#1581926000000000087> `3d`/);
      assert.doesNotMatch(person.description ?? "", /aaaaaaaa/);
      assert.doesNotMatch(person.description ?? "", /\(ElvenReader/);
      assert.doesNotMatch(person.description ?? "", /cccccccc/);
      assert.equal(
        cardOf(embeds, "Available Models").description,
        "**Model picker (2)**\n- **Claude:** `opus-5.5`\n- **xAI:** `grok-4.7`\n**Options:** `!model <name>[-version] [reasoning] [context]` (newest without a version)\n- **Reasoning:** `none` · `low` · `max`\n- **Context:** `default` · `long_context`\n**API only (2)**\n- **Chat:** `gpt-4o`\n- **Image:** `gpt-image-2.5-flare`",
      );
      const quotaCard = cardOf(embeds, "Usage & Quota");
      assert.match(quotaCard.description ?? "", /Account Quota:/);
      assert.doesNotMatch(quotaCard.description ?? "", /Enterprise/);
      assert.match(quotaCard.description ?? "", /15\.6%/);
      assert.match(quotaCard.description ?? "", /156\.0k \/ 1\.00M AIC/);
      assert.match(quotaCard.description ?? "", /\*\*Teto:\*\* \*\*70\.1%\*\* of total usage \(`109\.3k \/ 156\.0k AIC`\)/);
      assert.doesNotMatch(quotaCard.description ?? "", /Per-User Usage/);
      assert.doesNotMatch(quotaCard.description ?? "", /Local Today/);
      assert.doesNotMatch(quotaCard.description ?? "", /Local Month/);
      assert.equal(quotaCard.image?.url, "attachment://copilot-usage.png");
      assert.deepEqual([overview, modelsMsg, usersMsg, usageMsg].map(({ files }) => files), [undefined, undefined, undefined, ["copilot-usage.png"]]);

      // 2. Unchanged refresh skips redundant PATCH
      await dash.refresh(false);
      assert.equal(edited.length, 0);

      // 3. Only messages that changed are edited, and the first one, because it says when that was
      busy = true;
      await dash.refresh(false);
      assert.deepEqual(edited.map(({ id }) => id), [overview.id, usersMsg.id]);
      assert.match(cardOf(edited[0].embeds, "✦ MagicMaid Status").description ?? "", /🟢 Operational · ⚡ 1 active turn/);
      assert.equal(cardOf(edited[0].embeds, "✦ MagicMaid Status").color, 0x2ecc71);
      assert.equal(peopleOf(edited[1].embeds)[0].color, 0x3498db);

      // 4. Any new message in #status is intercepted and immediately deleted; status & banner messages are protected
      const statusSelfEvent: DiscordEventRecord = {
        guild_id: GUILD_ID,
        channel_id: STATUS_CH,
        id: usersMsg.id,
        author: { id: BOT_ID, username: "Teto", global_name: null, bot: true },
        content: "",
        timestamp: new Date().toISOString(),
        reply_to_message_id: null,
        mentions_bot: false,
        attachments: [],
        embed_count: 1,
      };
      assert.equal(dash.handleMessageCreate(statusSelfEvent), true);
      assert.equal(deletedMsgs.includes(usersMsg.id), false);
      assert.equal(deletedMsgs.includes(sent[0].id), false);
      assert.equal(deletedMsgs.includes(sent[1].id), false);

      const strayEvent: DiscordEventRecord = {
        ...statusSelfEvent,
        id: "1582159000000000099",
        author: { id: "200000000000000001", username: "owner_user", global_name: "Owner", bot: false },
        content: "stray message",
      };
      assert.equal(dash.handleMessageCreate(strayEvent), true);
      await within(20, () => {
        assert.ok(deletedMsgs.includes("1582159000000000099"));

        // 5. Stray thread created under #status is immediately deleted
        assert.equal(
          dash.handleThreadCreate({
            id: "1582160000000000000",
            guildId: GUILD_ID,
            parentId: STATUS_CH,
            ownerId: "200000000000000001",
            name: "bad-thread",
            type: 11,
            archived: false,
            locked: false,
            autoArchiveDuration: 1440,
          }),
          true,
        );
      });
      await within(20, () => {
        assert.deepEqual(deletedChannels, ["1582160000000000000"]);
      });

      dash.stop();

      await t.test("posts the cards below the banner, also if Discord reconnects during the start", async () => {
        const order: string[] = [];
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        const dashboard = new StatusDashboard({
          ...options,
          client: {
            ...client,
            sendMessage: async (channel, content, opts) => {
              if (!opts?.embeds && order.length === 1) await held;
              order.push(opts?.embeds ? "card" : "banner");
              return client.sendMessage(channel, content, opts);
            },
          },
        });
        const starts = [dashboard.start(), dashboard.start()];
        await new Promise((resolve) => setTimeout(resolve, 30));
        release();
        await Promise.all(starts);
        dashboard.stop();
        assert.deepEqual(order, ["banner", "banner", "card", "card", "card", "card"]);
      });

      await t.test("drops timed-out GPU and chart results but publishes current health and quota", async (ctx) => {
        ctx.mock.timers.enable({ apis: ["setTimeout"] });
        const logs: string[] = [];
        const sample = await options.usageProvider!({});
        let slow = false;
        let finishLate!: (png: Buffer) => void;
        let chartStarted!: () => void;
        const started = new Promise<void>((resolve) => { chartStarted = resolve; });
        const dashboard = new StatusDashboard({
          ...options,
          onLog: (msg) => logs.push(msg),
          fetchFn: async (url, init) => {
            if (slow && String(url).includes(":7777/")) return new Promise<Response>(() => {});
            return mockFetch(url, init);
          },
          usageProvider: async () => {
            if (slow) await new Promise((resolve) => setTimeout(resolve, 2_000));
            return sample;
          },
          usageChartRenderer: async () => {
            const outdatedPng = Buffer.from("fresh, but outdated");
            if (!slow) return { png: Buffer.from("fresh"), outdatedPng };
            chartStarted();
            return new Promise((resolve) => { finishLate = (png) => resolve({ png, outdatedPng }); });
          },
        });
        ctx.after(() => dashboard.stop());
        const before = sent.length;
        await dashboard.refresh(true);
        const [, , , posted] = sent.slice(before);
        assert.ok(cardOf(posted.embeds, "Usage & Quota").image);
        const alreadyEdited = edited.length;
        slow = true;
        sample.quota = { ...sample.quota!, percentRemaining: 12, creditsUsed: 880_000 };
        const pending = dashboard.refresh(true);
        await new Promise<void>((resolve) => setImmediate(resolve));
        ctx.mock.timers.tick(2_000);
        await started;
        ctx.mock.timers.tick(500);
        await pending;
        const updates = edited.slice(alreadyEdited);
        const current = updates.flatMap((update) => update.embeds ?? []);
        const update = updates.find(({ id }) => id === posted.id)!;
        assert.match(cardOf(current, "✦ MagicMaid Status").fields![0].value, /🟢 \*\*ACP Daemon/);
        assert.match(cardOf(current, "✦ MagicMaid Status").fields![2].value, /⚪ \*\*GPU server:\*\* unknown/);
        assert.doesNotMatch(cardOf(current, "✦ MagicMaid Status").description!, /Degraded|All Systems Operational/);
        assert.match(cardOf(current, "Usage & Quota").description!, /^🔴 .*88\.0%/m);
        assert.ok(cardOf(current, "Usage & Quota").image);
        assert.deepEqual(update.files, ["copilot-usage.png"], "the last chart stays, with a warning in it");
        assert.equal(update.replaceAttachments, true);
        assert.ok(logs.some((msg) => /GPU server.*deadline/.test(msg)));
        assert.ok(logs.some((msg) => /Usage chart.*deadline/.test(msg)));
        finishLate(Buffer.from("late"));
        slow = false;
        const recovered = await dashboard.buildMessages();
        assert.equal(chartOf(recovered), "fresh");
        assert.match(cardOf(recovered[0].embeds, "✦ MagicMaid Status").fields![2].value, /idle/);
      });

      await t.test("combines usage health without hiding independent data or changing the service headline", async (ctx) => {
        ctx.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-12-15T00:00:00.000Z") });
        const { quota, local } = await options.usageProvider!(options.providers.getSessionsByUser());
        let calls = 0;
        let slowRead = false;
        ctx.mock.method(CopilotUsageWorker.prototype, "read", async () => {
          if (slowRead) return new Promise<never>(() => {});
          return local;
        });
        const dashboard = new StatusDashboard({
          ...options,
          usageProvider: undefined,
          quotaProvider: async () => {
            calls++;
            if (calls === 2) return new Promise<never>(() => {});
            return { ...quota!, percentRemaining: 35 };
          },
        });
        ctx.after(() => dashboard.stop());
        const initial = await dashboard.buildMessages();
        assert.match(cardOf(initial.flatMap(({ embeds }) => embeds), "Usage & Quota").description!, /^🟡 .*65\.0%/m);
        slowRead = true;
        const sqlWait = dashboard.buildMessages();
        await new Promise<void>((resolve) => setImmediate(resolve));
        ctx.mock.timers.tick(2_500);
        const sqlMiss = await sqlWait;
        assert.match(cardOf(sqlMiss.flatMap(({ embeds }) => embeds), "Usage & Quota").description!, /^🟡 .*65\.0%/m);
        assert.match(peopleOf(sqlMiss.flatMap(({ embeds }) => embeds))[0].description!, /82\.0k ＡＩ\u200aℂ/, "the last numbers stay");
        assert.equal(chartOf(sqlMiss), "outdated");
        assert.equal(cardOf(sqlMiss.flatMap(({ embeds }) => embeds), "✦ MagicMaid Status").color, cardOf(initial.flatMap(({ embeds }) => embeds), "✦ MagicMaid Status").color);
        assert.equal(calls, 1);
        slowRead = false;
        ctx.mock.timers.tick(300_000);
        const quotaWait = dashboard.buildMessages();
        await new Promise<void>((resolve) => setImmediate(resolve));
        ctx.mock.timers.tick(2_500);
        const quotaMiss = await quotaWait;
        assert.match(peopleOf(quotaMiss.flatMap(({ embeds }) => embeds))[0].description!, /82\.0k ＡＩ\u200aℂ/);
        assert.equal(cardOf(quotaMiss.flatMap(({ embeds }) => embeds), "Usage & Quota").description, "⚪ **Account Quota:** unknown");
        assert.equal(chartOf(quotaMiss), "outdated");
        const restarted = new StatusDashboard({ ...options, usageProvider: async () => ({ local: null, quota: null }) });
        assert.equal(chartOf(await restarted.buildMessages()), "outdated", "also after a restart");
        restarted.stop();
        const recovered = await dashboard.buildMessages();
        assert.match(cardOf(recovered.flatMap(({ embeds }) => embeds), "Usage & Quota").description!, /^🟡 .*65\.0%/m);
        assert.equal(chartOf(recovered), "current");
        assert.equal(calls, 3);
      });

      await t.test("shows sandbox use against its limits without changing the headline", async () => {
        const mb = 1024 ** 2;
        const usage = {
          startedAt: "2026-01-10T00:00:00.500Z", diskBytes: 533 * mb, diskLimitBytes: 4096 * mb,
          memoryBytes: 42 * mb, memoryLimitBytes: 2048 * mb, processes: 54, processLimit: 256,
        };
        const card = async (readUsage: () => Promise<typeof usage | null>) => {
          const getSandboxes = () => [{ userId: "200000000000000001", readUsage }];
          const dashboard = new StatusDashboard({ ...options, providers: { ...options.providers, getSandboxes } });
          const embeds = await allCards(dashboard);
          dashboard.stop();
          assert.match(cardOf(embeds, "✦ MagicMaid Status").description!, /🟢 Operational/);
          const [user, ...lines] = peopleOf(embeds)[0].description!.split("\n");
          assert.match(user, /<@200000000000000001>/);
          assert.match(lines.pop()!, /<#1581926000000000087>/, "threads come after the sandbox");
          return { lines, color: peopleOf(embeds)[0].color };
        };
        assert.deepEqual(await card(async () => usage), {
          lines: [
            "> 🟢 **Sandbox** · started <t:1768003200:R>",
            "> **Disk:** `█░░░░░░░░░` **13%** (`530 MB / 4.0 GB`)",
            "> **Memory:** `40 MB / 2.0 GB` · **Processes:** `54 / 256`",
          ],
          color: 0x3498db,
        });
        const stopped = await card(async () => null);
        assert.deepEqual(stopped.lines, ["> ⚪ **Sandbox** · not running (starts with the next command)"]);
        const unknown = await card(async () => { throw new Error("Docker is down"); });
        assert.deepEqual(unknown.lines, ["> ⚪ **Sandbox** · unknown"]);
        const full = await card(async () => ({ ...usage, processes: 240 }));
        assert.equal(full.color, 0xe74c3c, "the fullest limit decides, not only disk");
        assert.match(full.lines[0], /🔴/);
      });

      await t.test("gives everyone a card of their own, and lists as many threads as Discord allows", async () => {
        const bridge = options.providers.getBridgeStatus();
        const [thread] = options.providers.getThreadSessions();
        const cards = async (counts: number[], settings: Partial<typeof thread> = {}, icons?: Map<string, string>) => {
          const userId = (i: number) => `20000000000000000${i + 1}`;
          const dashboard = new StatusDashboard({
            ...options,
            providers: {
              ...options.providers,
              getBridgeStatus: () => ({ ...bridge, users: counts.map((_, i) => ({ ...bridge.users[0], user_id: userId(i), role: i === 0 ? "admin" as const : "user" as const })) }),
              getThreadSessions: () => counts.flatMap((count, i) =>
                Array.from({ length: count }, (_, n) => ({ ...thread, ...settings, thread_id: `158192600000000${i}${100 + n}`, owner_user_id: userId(i) }))),
            },
          });
          if (icons) Object.assign(dashboard, { emojis: icons });
          const embeds = await allCards(dashboard);
          dashboard.stop();
          const titles = embeds.map(titleOf);
          const users = embeds.slice(titles.indexOf("Users & Threads"), titles.indexOf("Usage & Quota"));
          assert.ok(users.length <= 10 && users.reduce((sum, { description }) => sum + description!.length, 0) <= 6_000);
          const texts = counts.map((_, i) => {
            const from = users.findIndex(({ description }) => description!.includes(`<@${userId(i)}>`));
            const next = users.findIndex(({ description }) => description!.includes(`<@${userId(i + 1)}>`));
            return users.slice(from, next < 0 ? undefined : next).map(({ description }) => description!);
          });
          const shown = texts.map((own) => own.join("\n").match(/<#/g)?.length ?? 0);
          const more = texts.map((own) => Number(/\n…and (\d+) more\.$/.exec(own.join("\n"))?.[1] ?? 0));
          return { embeds, shown, more, cards: texts.map((own) => own.length) };
        };
        const all = await cards([0, 20]);
        assert.deepEqual([all.shown, all.more], [[0, 20], [0, 0]]);
        const { embeds } = all;
        assert.deepEqual(embeds.map(titleOf), ["✦ MagicMaid Status", undefined, "Available Models (4)", undefined, "Users & Threads", undefined, undefined, "Usage & Quota", undefined]);
        const [first, second] = peopleOf(embeds);
        assert.match(first.description!, /<@200000000000000001> 👑 —/, "an admin");
        assert.match(second.description!, /<@200000000000000002> 👤 —/, "a user");

        const custom = await cards([8, 25], { model: "claude-opus-5.6", reasoning_effort: "max" });
        assert.deepEqual([custom.shown, custom.more], [[8, 25], [0, 0]]);

        const icons = new Map(["co_claude", "eff_max", "ctx_long", "co_unknown"].map((icon) => [icon, `<:${icon}:700000000000000001>`]));
        const formatted = await cards([8, 40], { model: "claude-opus-5.6", reasoning_effort: "max" }, icons);
        assert.deepEqual(formatted.cards, [1, 1], "one card per person, even with more formatting than it can show");
        assert.deepEqual([formatted.shown[0], formatted.more[0]], [8, 0]);
        assert.ok(formatted.shown[1] >= 15 && formatted.more[1] > 0, "the rest is counted");
        assert.equal(formatted.shown[1] + formatted.more[1], 40);

        const crowded = await cards([5, 200]);
        assert.deepEqual([crowded.shown[0], crowded.more[0]], [5, 0], "a long list doesn't push out a short one");
        assert.ok(crowded.shown[1] > 20 && crowded.more[1] > 0);
        assert.equal(crowded.shown[1] + crowded.more[1], 200);

        const long = await cards([60, 60], { model: "a-model-with-a-rather-long-name-that-takes-room" });
        assert.ok(Math.abs(long.shown[0] - long.shown[1]) <= 1, "what's left is shared evenly");
        assert.ok(long.more.every((count) => count > 0));
      });

      await t.test("shows how close main chats and threads are to a summary, and how much more they cost than if cached", async () => {
        const asked: string[][] = [];
        const card = async (contextProvider: StatusDashboardOptions["contextProvider"]) => {
          const dashboard = new StatusDashboard({ ...options, contextProvider });
          const embeds = await allCards(dashboard);
          dashboard.stop();
          return peopleOf(embeds)[0].description!.split("\n");
        };
        const lines = await card(async (ids) => {
          asked.push([...ids]);
          return new Map([[ids[0], { tokens: 790_000, summarizedAt: 761_600, costFactor: 1.4 }], [ids[1], { tokens: 80_000, summarizedAt: 160_000, costFactor: 9.4 }]]);
        });
        assert.deepEqual(asked, [["aaaaaaaa-0000-4000-8000-000000000001", "cccccccc-0000-4000-8000-000000000003"]]);
        const plain = (line: string) => line.replaceAll("\u00a0", " ");
        const threadLine = (all: string[]) => plain(all.find((line) => line.includes("<#1581926000000000087>"))!);
        assert.match(plain(lines[0]), / ＡＩ\u200aℂ` · `███` `1×`$/);
        assert.match(threadLine(lines), /^\S+ `█▌ ` `9× –` <#1581926000000000087>.* `3d`$/);
        bySessionMonth["cccccccc-0000-4000-8000-000000000003"] = 7_140;
        const used = await card(async (ids) => new Map([[ids[1], { tokens: 80_000, summarizedAt: 160_000, costFactor: 9.4 }]]));
        assert.match(threadLine(used), / `9× 7\u033fℂ` <#/);
        delete bySessionMonth["cccccccc-0000-4000-8000-000000000003"];
        assert.deepEqual(
          formatCreditsColumn([0, 0.4, 25, 101, 500, 501, 899, 900, 6_900, 7_100, 7_140, 7_899, 33_402]),
          ["  –", " 0\u033fℂ", " 0\u033fℂ", " 0\u033fℂ", " 0\u033fℂ", " 1\u0333ℂ", " 1\u0333ℂ", " 1ℂ", " 7ℂ", " 7ℂ", " 7\u033fℂ", " 8\u0333ℂ", "33\u033fℂ"],
        );
        assert.deepEqual(
          formatCreditsColumn([0, 7_000, 156_080, 999_499, 1_240_000]),
          ["   –", "  7ℂ", "156ℂ", "999\u033fℂ", "1.2M"],
          "one longer number widens all of them",
        );
        const partly = await card(async (ids) => new Map([[ids[0], { tokens: null, summarizedAt: 761_600, costFactor: 9.6 }]]));
        assert.match(plain(partly[0]), /`   ` `!×`$/);
        assert.match(threadLine(partly), /^\S+ `   ` ` – –` <#/, "it still lines up");
        const unknown = await card(async () => { throw new Error("locked"); });
        assert.match(unknown.at(-1)!, /^\S+ <#1581926000000000087>.* `3d`$/, "it's left out");

        const scheduled = new StatusDashboard({ ...options, providers: { ...options.providers, getThreadScheduleCount: () => 2, hasBackgroundJobs: () => true } });
        assert.match(peopleOf(await allCards(scheduled))[0].description!, /<#1581926000000000087>.* `⏰\ufe0e` `⚙\ufe0e` `3d`$/m);
        scheduled.stop();

        const ids = { pinned: "158192600000000011", recent: "158192600000000012", working: "158192600000000013" };
        const [{ pinned: _, ...unpinned }] = options.providers.getThreadSessions();
        const sorted = new StatusDashboard({
          ...options,
          providers: {
            ...options.providers,
            getThreadSessions: () => [
              { ...unpinned, thread_id: ids.working, last_used_at: new Date(Date.now() - 5 * 86_400_000).toISOString() },
              { ...unpinned, thread_id: ids.recent, last_used_at: new Date().toISOString() },
              { ...unpinned, thread_id: ids.pinned, pinned: true },
            ],
            getThreadRuntimeStatus: (id) => ({ connected: true, pid: 1111, busy: id === ids.working, queue_length: 0 }),
          },
        });
        const order = [...peopleOf(await allCards(sorted))[0].description!.matchAll(/<#(\d+)>/g)].map(([, id]) => id);
        sorted.stop();
        assert.deepEqual(order, [ids.pinned, ids.working, ids.recent], "a working one counts as just used");
      });

      await t.test("keeps going when a refresh fails", async () => {
        const logs: string[] = [];
        let isBroken = false;
        const dashboard = new StatusDashboard({
          ...options,
          onLog: (message) => logs.push(message),
          providers: {
            ...options.providers,
            getThreadSessions: () => {
              if (isBroken) throw new Error("damaged threads");
              return options.providers.getThreadSessions();
            },
          },
        });
        await dashboard.refresh(true);
        isBroken = true;
        await dashboard.refresh(true);
        assert.ok(logs.some((message) => /Failed to refresh.*damaged threads/.test(message)));
        isBroken = false;
        const alreadyEdited = edited.length;
        await dashboard.refresh(true);
        assert.equal(edited.length, alreadyEdited + 4);
        dashboard.stop();
      });

      await t.test("distinguishes an unavailable daemon from an inconclusive response", async () => {
        const dashboard = new StatusDashboard({
          ...options,
          fetchFn: async (url, init) => {
            if (String(url).includes(":3848/")) return new Response(null, { status: 503 });
            if (String(url).includes(":8765/")) return Response.json({});
            return mockFetch(url, init);
          },
        });
        const embed = cardOf(await allCards(dashboard), "✦ MagicMaid Status");
        assert.match(embed.description!, /🔴 Degraded/);
        assert.match(embed.fields![0].value, /🔴 \*\*ACP Daemon/);
        assert.match(embed.fields![1].value, /⚪ \*\*Local ASR:\*\* unknown/);
        assert.match(embed.fields![1].value, /🟢 \*\*Local TTS/);
        dashboard.stop();
      });

      await t.test("shows unknown when Copilot's models can't be read", async () => {
        const dashboard = new StatusDashboard({ ...options, modelsProvider: async () => null });
        const embeds = await allCards(dashboard);
        assert.equal(cardOf(embeds, "Available Models").description, "⚪ Unknown (Copilot's model list couldn't be read; retrying next refresh)");
        dashboard.stop();
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps its messages in order, without duplicates, whatever happens to them", async () => {
    let seq = 100;
    let failure: { on: "get" | "send" | "edit" | "delete"; error: Error; after?: number; isApplied?: boolean } | null = null;
    let calls: string[] = [];
    const channel: MessageSummary[] = [];
    const shown = () => channel.map(({ content, id }) => content || texts.get(id));
    const texts = new Map<string, string>();
    /** Runs a request, which can fail before or after Discord applied it. */
    const request = <T>(kind: NonNullable<typeof failure>["on"], apply: () => T): T => {
      calls.push(kind);
      const failing = failure?.on === kind && (failure.after ?? 0) <= 0 ? failure : null;
      if (failure?.on === kind && failure.after) failure.after -= 1;
      const result = failing && !failing.isApplied ? null : apply();
      if (failing) throw failing.error;
      return result!;
    };
    const post = (text: string, author = BOT_ID, embed_count = 1): MessageSummary => {
      const message = { id: String(++seq), author: { id: author }, content: embed_count ? "" : text, embed_count } as MessageSummary;
      channel.push(message);
      texts.set(message.id, text);
      return message;
    };
    const unknown = () => new DiscordApiError("Unknown Message", { status: 404, code: 10008 });
    const indexOf = (id: string) => {
      const index = channel.findIndex((m) => m.id === id);
      if (index < 0) throw unknown();
      return index;
    };
    const uploads: string[] = [];
    const client = {
      getMessages: async () => request("get", () => ({ messages: [...channel].reverse() })),
      sendMessage: async (_ch: string, _text: string, { embeds, files }: { embeds: DiscordEmbed[]; files?: unknown[] }) =>
        request("send", () => (files && uploads.push("send"), post(embeds[0].description!))),
      editMessage: async (_ch: string, id: string, _text: string, { embeds, files }: { embeds: DiscordEmbed[]; files?: unknown[] }) =>
        request("edit", () => (files && uploads.push("edit"), texts.set(channel[indexOf(id)].id, embeds[0].description!), channel[indexOf(id)])),
      deleteMessage: async (_ch: string, id: string) => request("delete", () => channel.splice(indexOf(id), 1)),
    };
    const banner = post("banner", BOT_ID, 0);
    const create = () => new CardMessages({
      channelId: STATUS_CH,
      client: client as never,
      isCardMessage: ({ author, embed_count }) => author.id === BOT_ID && embed_count > 0,
      isInPlace: (id) => compareIds(banner.id, id) < 0,
      isStopped: () => false,
      log: () => {},
    });
    const messages = (...contents: string[]): CardMessage[] => contents.map((description, i) => ({
      embeds: [{ description }], fingerprint: description, ...(i === 2 ? { image: { key: "chart", filename: "c.png", data: Buffer.from("png") } } : {}),
    }));
    const offline = new DiscordApiError("timed out", { status: 0 });
    let cards = create();
    const publish = async (contents: string[], force = false) => {
      calls = [];
      await cards.publish(messages(...contents), force);
      return shown();
    };

    post("the single message from before");
    assert.deepEqual(await publish(["a", "b", "c"]), ["banner", "a", "b", "c"]);
    const ids = channel.map(({ id }) => id);

    assert.deepEqual(await publish(["a", "B", "c"]), ["banner", "a", "B", "c"]);
    assert.deepEqual(calls, ["edit", "edit"], "only what changed, and the first one with the time");
    await publish(["a", "B", "c"]);
    assert.equal(calls.length, 0);
    assert.deepEqual(uploads, ["send"], "the picture stays");

    for (const isApplied of [false, true]) {
      failure = { on: "edit", error: offline, isApplied };
      await publish(["a2", "b2", "c2"]);
      failure = null;
      assert.deepEqual(await publish(["a2", "b2", "c2"]), ["banner", "a2", "b2", "c2"]);
    }
    assert.deepEqual(channel.map(({ id }) => id), ids, "a failed edit never posts anything");

    cards = create();
    assert.deepEqual(await publish(["a3", "b3", "c3"]), ["banner", "a3", "b3", "c3"]);
    assert.deepEqual(channel.map(({ id }) => id), ids, "a restart finds them again");

    channel.splice(2, 1);
    failure = { on: "delete", error: offline };
    await publish(["a", "b", "c"], true);
    assert.ok(!calls.includes("send"), "nothing is posted while old ones are left");
    failure = null;
    assert.deepEqual(await publish(["a", "b", "c"]), ["banner", "a", "b", "c"]);

    for (const isApplied of [false, true]) {
      channel.splice(1);
      cards = create();
      failure = { on: "send", error: offline, after: 1, isApplied };
      await publish(["a", "b", "c"]);
      failure = { on: "get", error: offline };
      await publish(["a", "b", "c"]);
      assert.ok(!calls.includes("send"), "it never posts without checking first");
      failure = null;
      assert.deepEqual(await publish(["a", "b", "c"]), ["banner", "a", "b", "c"]);
      assert.equal(calls.includes("delete"), isApplied, "it continues where it stopped, if that's certain");
    }
    assert.ok(cards.owns(channel[3].id) && !cards.owns(banner.id));
  });

  it("recovers from a cancelled SQLite read without returning the previous request's usage", async (t) => {
    const sqlite = process.getBuiltinModule?.("node:sqlite");
    if (!sqlite) return t.skip("node:sqlite unavailable");
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dashboard-sqlite-"));
    const dbPath = path.join(tmpDir, "usage.db");
    const reader = new CopilotUsageWorker((msg) => t.diagnostic(msg));
    try {
      const db = new sqlite.DatabaseSync(dbPath);
      try {
        db.exec(`
          CREATE TABLE assistant_usage_events (session_id TEXT, created_at TEXT, total_nano_aiu INTEGER);
          INSERT INTO assistant_usage_events VALUES ('a', '2026-12-01', 1000000000), ('b', '2026-12-02', 3000000000);
        `);
      } finally {
        db.close();
      }
      const opts = { dbPath, now: new Date("2026-12-15") };
      const abort = new AbortController();
      const pending = reader.read({ ...opts, userSessionIds: { user: ["a"] } }, abort.signal);
      abort.abort();
      await assert.rejects(pending, /stopped/);
      const signal = new AbortController().signal;
      const next = await reader.read({ ...opts, userSessionIds: { user: ["b"] } }, signal);
      assert.deepEqual(next?.byUserMonth.user, { aiCredits: 3, apiCalls: 1 });
      assert.deepEqual(next?.bySessionMonth, { a: 1, b: 3 });
      const following = await reader.read({ ...opts, userSessionIds: { user: ["a"] } }, signal);
      assert.deepEqual(following?.byUserMonth.user, { aiCredits: 1, apiCalls: 1 });
    } finally {
      reader.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reads a conversation's size, when it's summarized, and what its last day cost compared to cached input", async (t) => {
    const sqlite = process.getBuiltinModule?.("node:sqlite");
    if (!sqlite) return t.skip("node:sqlite unavailable");
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dashboard-context-"));
    const dbPath = path.join(tmpDir, "usage.db");
    try {
      const db = new sqlite.DatabaseSync(dbPath);
      try {
        db.exec(`
          CREATE TABLE assistant_usage_events (
            id INTEGER PRIMARY KEY, session_id TEXT, agent_id TEXT, initiator TEXT, input_tokens INTEGER, output_tokens INTEGER, token_details_json TEXT, created_at TEXT
          );
        `);
        const add = db.prepare(
          "INSERT INTO assistant_usage_events (session_id, agent_id, initiator, input_tokens, output_tokens, token_details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        );
        const step = (session: string, cached: number, written: number, { hoursAgo = 1, agent = null, initiator = "agent", cachedPrice = 20 }: {
          hoursAgo?: number; agent?: string | null; initiator?: string; cachedPrice?: number;
        } = {}) => {
          const price = (tokenType: string, tokenCount: number, costPerBatch: number) => ({ tokenType, tokenCount, costPerBatch, batchSize: 1_000_000 });
          const prices = [price("cache_read", cached, cachedPrice), price("cache_write", written, 500), price("output", 500, 2_000)];
          add.run(session, agent, initiator, cached + written, 500, JSON.stringify(prices), new Date(Date.now() - hoursAgo * 3_600_000).toISOString());
        };
        step("a", 0, 9_000, { hoursAgo: 25 });
        step("a", 1_000, 0);
        step("a", 500, 500);
        step("a", 0, 90_000, { agent: "helper", initiator: "sub-agent" });
        step("summarized", 1_000, 0);
        step("summarized", 0, 800_000, { initiator: "compaction" });
        step("cheap misses", 0, 1_000, { cachedPrice: 125 });
        step("unused", 1_000, 0, { hoursAgo: 30 });
      } finally {
        db.close();
      }
      const record = (maxPromptTokens: number, interactionType = "conversation-agent") =>
        JSON.stringify({ type: "session.usage_record", data: { usage: { interactionType, maxPromptTokens } } });
      const logs: Record<string, string[]> = {
        a: [record(952_000), record(200_000), record(100_000, "conversation-subagent"), JSON.stringify({ type: "user.message", data: { content: record(1) } })],
        summarized: [record(922_000), JSON.stringify({ type: "tool.execution_complete", data: { result: "x".repeat(300 * 1024) } })],
        "cheap misses": [JSON.stringify({ type: "session.start", data: {} })],
      };
      for (const [id, lines] of Object.entries(logs)) {
        mkdirSync(path.join(tmpDir, id));
        writeFileSync(path.join(tmpDir, id, "events.jsonl"), `${lines.join("\n")}\n`);
      }
      const contexts = await readSessionContexts(["a", "summarized", "cheap misses", "unused", "new"], dbPath, tmpDir);
      const rounded = [...contexts].map(([id, context]) => [id, { ...context, costFactor: context.costFactor && Number(context.costFactor.toFixed(6)) }]);
      assert.deepEqual(Object.fromEntries(rounded), {
        a: { tokens: 1_500, summarizedAt: 160_000, costFactor: 7 },
        summarized: { tokens: null, summarizedAt: 737_600, costFactor: 1 },
        "cheap misses": { tokens: 1_500, summarizedAt: null, costFactor: 4 },
        unused: { tokens: 1_500, summarizedAt: null, costFactor: null },
      });
      assert.equal((await readSessionContexts(["a"], path.join(tmpDir, "none.db"))).size, 0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("computes monthly projection to reset date and renders a real dark-mode PNG via render-usage-chart.py", async () => {
    const now = new Date("2026-12-15T00:00:00.000Z");
    const projection = computeMonthlyProjection(
      {
        quota: {
          ok: true,
          plan: "enterprise",
          sku: "copilot_enterprise_seat_multi_quota",
          resetDate: "2027-01-01",
          resetDateUtc: "2027-01-01T00:00:00.000Z",
          tokenBasedBilling: true,
          unlimited: false,
          entitlement: 1_000_000,
          creditsUsed: 160_000,
          remaining: 840_000,
          percentRemaining: 84.0,
          overageCount: 0,
          overagePermitted: true,
        },
        local: {
          dailyMonth: [
            { date: "2026-12-08", aiCredits: 20_000, apiCalls: 1000 },
            { date: "2026-12-09", aiCredits: 30_000, apiCalls: 1500 },
            { date: "2026-12-10", aiCredits: 35_000, apiCalls: 1700 },
            { date: "2026-12-11", aiCredits: 25_000, apiCalls: 1200 },
            { date: "2026-12-12", aiCredits: 15_000, apiCalls: 800 },
            { date: "2026-12-13", aiCredits: 15_000, apiCalls: 800 },
            { date: "2026-12-14", aiCredits: 20_000, apiCalls: 1000 },
          ],
          byUserMonth: {},
          bySessionMonth: {},
        },
      },
      now,
    );

    assert.ok(projection);
    assert.equal(projection.totalDays, 31);
    assert.equal(projection.elapsedDays, 14);
    assert.equal(projection.remainingDays, 17);
    assert.ok(projection.projectedEndRecent > projection.projectedEndMtd);
    assert.ok(projection.projectedEndRecent > 500_000 && projection.projectedEndRecent < 560_000);
    assert.equal(projection.projectedExhaustionDay, null);

    const chart = await renderCopilotUsageChart(projection);
    for (const png of [chart!.png, chart!.outdatedPng]) {
      assert.ok(png.length > 5_000, "Expected non-trivial rendered PNG buffer");
      // Check PNG magic bytes
      assert.deepEqual(png.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }
    assert.notDeepEqual(chart!.png, chart!.outdatedPng);
  });

  it("formats compact (Company)(Effort)(Context) model badges with placeholders for unknown models and syncs application emojis", async () => {
    const uploaded: string[] = [];
    const emojiMap = await syncAppEmojis({
      applicationId: BOT_ID,
      client: {
        listApplicationEmojis: async () => [{ id: "1001", name: "co_gemini" }],
        createApplicationEmoji: async (_appId, name, bytes) => {
          assert.ok(bytes.length > 100);
          uploaded.push(name);
          return { id: String(2000 + uploaded.length), name };
        },
      },
    });

    assert.equal(emojiMap.get("co_gemini"), "<:co_gemini:1001>");
    assert.ok(uploaded.includes("co_claude"));
    assert.ok(uploaded.includes("co_unknown"));
    assert.ok(uploaded.includes("eff_high"));
    assert.ok(uploaded.includes("eff_unknown"));
    assert.ok(uploaded.includes("ctx_long"));
    assert.ok(uploaded.includes("ctx_unknown"));
    assert.equal(uploaded.includes("co_gemini"), false, "Should not re-upload already existing emoji");

    const neonBadge = formatModelBadge({
      model: "gemini-4-neon",
      reasoningEffort: "high",
      contextTier: "long_context",
      emojiMap,
    });
    assert.equal(
      neonBadge,
      `${emojiMap.get("co_gemini")}${emojiMap.get("eff_high")}${emojiMap.get("ctx_long")} ɴᴇᴏɴ⁴`,
    );

    assert.match(formatModelBadge({ model: "gpt-5.6-sol-fast", emojiMap }), / ꜱᴏʟ ꜰᴀꜱᴛ⁵·⁶$/);

    const unknownBadge = formatModelBadge({
      model: "deepseek-r2",
      reasoningEffort: "turbo_future",
      contextTier: "mega_future",
      emojiMap,
    });
    assert.equal(
      unknownBadge,
      `${emojiMap.get("co_unknown")}${emojiMap.get("eff_unknown")}${emojiMap.get("ctx_unknown")} ᴅᴇᴇᴘꜱᴇᴇᴋ ʀ²`,
    );

    const grouped = formatAvailableModelsList(
      ["auto", "auto", "gemini-4-neon", "claude-opus-5.5", "gpt-6.3-astra"],
      "gemini-4-neon",
    );
    assert.equal(grouped[0], "**Available Models (4)**");
    assert.ok(grouped.some((l) => l.includes("**Gemini:**") && l.includes("**`neon-4`**")));
    assert.ok(grouped.some((l) => l.includes("**Claude:**") && l.includes("`opus-5.5`")));
    assert.ok(grouped.some((l) => l.includes("**OpenAI:**") && l.includes("`astra-6.3`")));
    const icons = new Map([["co_openai", "<:co_openai:1>"]]);
    assert.deepEqual(formatAvailableModelsList(["gpt-6.3-astra", "grok-4.7"], null, { icons }).slice(1), [
      "- <:co_openai:1> **OpenAI:** `astra-6.3`",
      "- **xAI:** `grok-4.7`",
    ]);

    const ranked = ["gpt-6-luna", "gpt-6.9-sol", "gpt-5.6-sol-fast", "gpt-6.1-terra", "gpt-6.10-sol", "gpt-5.6-sol", "gpt-6.10-astra", "gpt-7-new"];
    const categories = new Map(ranked.slice(0, -1).map((m) => [m, m.endsWith("luna") ? "lightweight" : m.endsWith("terra") ? "versatile" : "powerful"]));
    assert.equal(
      formatAvailableModelsList(ranked, null, { categories })[1],
      "- **OpenAI:** `astra-6.10` · `sol-6.10` · `sol-6.9` · `sol-5.6` · `sol-fast-5.6` · `terra-6.1` · `luna-6` · `new-7`",
      "Copilot's rating first, then newest; unrated models last",
    );
  });
});
