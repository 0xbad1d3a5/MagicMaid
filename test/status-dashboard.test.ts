import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { formatAvailableModelsList } from "../dist/models/model-controller.js";
import {
  CopilotUsageWorker,
  computeMonthlyProjection,
  renderCopilotUsageChart,
} from "../dist/dashboard/copilot-usage.js";
import { DiscordApiError, type DiscordEmbed } from "../dist/discord/rest-client.js";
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
import { formatAge } from "../dist/dashboard/cards/users-cards.js";
import { readSessionContexts } from "../dist/dashboard/session-context.js";

const GUILD_ID = "300000000000000001";
const STATUS_CH = "1582152000000000040";
const BOT_ID = "1580397000000000002";
const USER_ID = "200000000000000002";

const titleOf = ({ description }: DiscordEmbed) => /^# (.*)/.exec(description ?? "")?.[1];

function cardOf(embeds: readonly DiscordEmbed[] | undefined, title: string): DiscordEmbed {
  const card = embeds?.find((embed) => titleOf(embed)?.startsWith(title));
  assert.ok(card, `no card called ${title}`);
  return card;
}

/** Everyone's own card, which has no title. */
const peopleOf = (embeds: readonly DiscordEmbed[] | undefined) => (embeds ?? []).filter((embed) => !titleOf(embed));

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
      assert.equal(sent.length, 3);
      assert.deepEqual(sent[0].files, ["banner.png"]);
      assert.equal(sent[0].silent, true);
      assert.equal(sent[1].content, "Magic Maid Lyrics");
      assert.equal(sent[1].silent, true);
      const statusMsg = sent[2];
      assert.equal(statusMsg.silent, true);
      const embeds = statusMsg.embeds ?? [];
      assert.equal(embeds.length, 5);
      const status = cardOf(embeds, "✦ MagicMaid Status");
      const [person] = peopleOf(embeds);
      assert.match(status.description!, /^# ✦ MagicMaid Status\n\u200b\n/);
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
      assert.match(person.description ?? "", /82\.0k AIC/);
      // The configured model isn't in Copilot's list: warning sits right after the model badge.
      assert.match(person.description ?? "", / ⚠️ · `82\.0k AIC`/);
      assert.doesNotMatch(person.description ?? "", /outage/);
      assert.match(person.description ?? "", /🟢 <#1581926000000000087> · `3d`/);
      assert.doesNotMatch(person.description ?? "", /aaaaaaaa/);
      assert.doesNotMatch(person.description ?? "", /\(ElvenReader/);
      assert.doesNotMatch(person.description ?? "", /cccccccc/);
      assert.equal(
        cardOf(embeds, "Available Models").description,
        "# Available Models (4)\n\u200b\n**Model picker (2)**\n- **Claude:** `opus-5.5`\n- **xAI:** `grok-4.7`\n**Options:** `!model <name>[-version] [reasoning] [context]` (newest without a version)\n- **Reasoning:** `none` · `low` · `max`\n- **Context:** `default` · `long_context`\n**API only (2)**\n- **Chat:** `gpt-4o`\n- **Image:** `gpt-image-2.5-flare`",
      );
      const quotaCard = cardOf(embeds, "Usage & Quota");
      assert.match(quotaCard.description!, /^# Usage & Quota\n\u200b\n/);
      assert.match(quotaCard.description ?? "", /Account Quota:/);
      assert.doesNotMatch(quotaCard.description ?? "", /Enterprise/);
      assert.match(quotaCard.description ?? "", /15\.6%/);
      assert.match(quotaCard.description ?? "", /156\.0k \/ 1\.00M AIC/);
      assert.match(quotaCard.description ?? "", /\*\*Teto:\*\* \*\*70\.1%\*\* of total usage \(`109\.3k \/ 156\.0k AIC`\)/);
      assert.doesNotMatch(quotaCard.description ?? "", /Per-User Usage/);
      assert.doesNotMatch(quotaCard.description ?? "", /Local Today/);
      assert.doesNotMatch(quotaCard.description ?? "", /Local Month/);
      assert.equal(quotaCard.image?.url, "attachment://copilot-usage.png");
      assert.deepEqual(statusMsg.files, ["copilot-usage.png"]);

      // 2. Unchanged refresh skips redundant PATCH
      await dash.refresh(false);
      assert.equal(edited.length, 0);

      // 3. State change triggers JSON-only in-place edit reusing CDN image URL (no PNG re-upload / no flash!)
      busy = true;
      await dash.refresh(false);
      assert.equal(edited.length, 1);
      assert.equal(edited[0].id, statusMsg.id);
      assert.equal(edited[0].files, undefined);
      assert.equal(cardOf(edited[0].embeds, "Usage & Quota").image?.url, "attachment://copilot-usage.png");
      assert.match(cardOf(edited[0].embeds, "✦ MagicMaid Status").description ?? "", /🟢 Operational · ⚡ 1 active turn/);
      assert.equal(cardOf(edited[0].embeds, "✦ MagicMaid Status").color, 0x2ecc71);
      assert.equal(peopleOf(edited[0].embeds)[0].color, 0x3498db);

      // 4. Any new message in #status is intercepted and immediately deleted; status & banner messages are protected
      const statusSelfEvent: DiscordEventRecord = {
        guild_id: GUILD_ID,
        channel_id: STATUS_CH,
        id: statusMsg.id,
        author: { id: BOT_ID, username: "Teto", global_name: null, bot: true },
        content: "",
        timestamp: new Date().toISOString(),
        reply_to_message_id: null,
        mentions_bot: false,
        attachments: [],
        embed_count: 1,
      };
      assert.equal(dash.handleMessageCreate(statusSelfEvent), true);
      assert.equal(deletedMsgs.includes(statusMsg.id), false);
      assert.equal(deletedMsgs.includes(sent[0].id), false);
      assert.equal(deletedMsgs.includes(sent[1].id), false);

      const strayEvent: DiscordEventRecord = {
        ...statusSelfEvent,
        id: "1582159000000000099",
        author: { id: "200000000000000001", username: "owner_user", global_name: "Owner", bot: false },
        content: "stray message",
      };
      assert.equal(dash.handleMessageCreate(strayEvent), true);
      await new Promise((r) => setTimeout(r, 20));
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
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(deletedChannels, ["1582160000000000000"]);

      dash.stop();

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
        await dashboard.refresh(true);
        assert.ok(cardOf(edited.at(-1)?.embeds, "Usage & Quota").image);
        slow = true;
        sample.quota = { ...sample.quota!, percentRemaining: 12, creditsUsed: 880_000 };
        const pending = dashboard.refresh(true);
        await new Promise<void>((resolve) => setImmediate(resolve));
        ctx.mock.timers.tick(2_000);
        await started;
        ctx.mock.timers.tick(500);
        await pending;
        const update = edited.at(-1)!;
        const current = update.embeds!;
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
        const recovered = await dashboard.buildEmbed();
        assert.equal(recovered.chartPng?.toString(), "fresh");
        assert.ok(recovered.needChartUpload);
        assert.match(cardOf(recovered.embeds, "✦ MagicMaid Status").fields![2].value, /idle/);
      });

      await t.test("combines usage health without hiding independent data or changing the service headline", async (ctx) => {
        ctx.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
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
        const initial = await dashboard.buildEmbed();
        assert.match(cardOf(initial.embeds, "Usage & Quota").description!, /^🟡 .*65\.0%/m);
        slowRead = true;
        const sqlWait = dashboard.buildEmbed();
        await new Promise<void>((resolve) => setImmediate(resolve));
        ctx.mock.timers.tick(2_500);
        const sqlMiss = await sqlWait;
        assert.match(cardOf(sqlMiss.embeds, "Usage & Quota").description!, /^🟡 .*65\.0%/m);
        assert.match(peopleOf(sqlMiss.embeds)[0].description!, /82\.0k AIC/, "the last numbers stay");
        assert.equal(sqlMiss.chartPng?.toString(), "outdated");
        assert.ok(sqlMiss.needChartUpload);
        assert.equal(cardOf(sqlMiss.embeds, "✦ MagicMaid Status").color, cardOf(initial.embeds, "✦ MagicMaid Status").color);
        assert.equal(calls, 1);
        slowRead = false;
        ctx.mock.timers.tick(300_000);
        const quotaWait = dashboard.buildEmbed();
        await new Promise<void>((resolve) => setImmediate(resolve));
        ctx.mock.timers.tick(2_500);
        const quotaMiss = await quotaWait;
        assert.match(peopleOf(quotaMiss.embeds)[0].description!, /82\.0k AIC/);
        assert.equal(cardOf(quotaMiss.embeds, "Usage & Quota").description, "# Usage & Quota\n\u200b\n⚪ **Account Quota:** unknown");
        assert.equal(quotaMiss.chartPng?.toString(), "outdated");
        const restarted = new StatusDashboard({ ...options, usageProvider: async () => ({ local: null, quota: null }) });
        assert.equal((await restarted.buildEmbed()).chartPng?.toString(), "outdated", "also after a restart");
        restarted.stop();
        const recovered = await dashboard.buildEmbed();
        assert.match(cardOf(recovered.embeds, "Usage & Quota").description!, /^🟡 .*65\.0%/m);
        assert.equal(recovered.chartPng?.toString(), "current");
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
          const { embeds } = await dashboard.buildEmbed();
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

      await t.test("gives everyone a card of their own, with as many threads as Discord allows", async () => {
        const bridge = options.providers.getBridgeStatus();
        const [thread] = options.providers.getThreadSessions();
        const cards = async (counts: number[], settings: Partial<typeof thread> = {}) => {
          const userId = (i: number) => `20000000000000000${i + 1}`;
          const dashboard = new StatusDashboard({
            ...options,
            providers: {
              ...options.providers,
              getBridgeStatus: () => ({ ...bridge, users: counts.map((_, i) => ({ ...bridge.users[0], user_id: userId(i) })) }),
              getThreadSessions: () => counts.flatMap((count, i) =>
                Array.from({ length: count }, (_, n) => ({ ...thread, ...settings, thread_id: `158192600000000${i}${100 + n}`, owner_user_id: userId(i) }))),
            },
          });
          const { embeds } = await dashboard.buildEmbed();
          dashboard.stop();
          const length = embeds.reduce((sum, e) => sum + e.description!.length + (e.fields ?? []).reduce((all, f) => all + f.name.length + f.value.length, 0), 0);
          assert.ok(length <= 6_000, `${length} characters`);
          const shown = peopleOf(embeds).map(({ description }) => description!.match(/<#/g)?.length ?? 0);
          const more = peopleOf(embeds).map(({ description }) => Number(/\n\u2003…and (\d+) more\.$/.exec(description!)?.[1] ?? 0));
          return { embeds, shown, more };
        };
        const all = await cards([0, 20]);
        assert.deepEqual([all.shown, all.more], [[0, 20], [0, 0]]);
        const { embeds } = all;
        assert.deepEqual(embeds.map(titleOf), ["✦ MagicMaid Status", "Available Models (4)", "Users & Threads", undefined, undefined, "Usage & Quota"]);
        const [first, second] = peopleOf(embeds);
        assert.match(first.description!, /<@200000000000000001>/);
        assert.match(second.description!, /<@200000000000000002>/);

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
          const { embeds } = await dashboard.buildEmbed();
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
        assert.match(plain(lines[0]), / AIC` · `███` `1×`$/);
        assert.match(threadLine(lines), /^\u2003\S+ `█▌ ` `9×` <#1581926000000000087>.* · `3d`$/);
        const partly = await card(async (ids) => new Map([[ids[0], { tokens: null, summarizedAt: 761_600, costFactor: 9.6 }]]));
        assert.match(plain(partly[0]), /`   ` `!×`$/);
        assert.match(threadLine(partly), /^\u2003\S+ `   ` ` –` <#/, "it still lines up");
        const unknown = await card(async () => { throw new Error("locked"); });
        assert.match(unknown.at(-1)!, /^\u2003\S+ <#1581926000000000087>.* · `3d`$/, "it's left out");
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
        const embed = cardOf((await dashboard.buildEmbed()).embeds, "✦ MagicMaid Status");
        assert.match(embed.description!, /🔴 Degraded/);
        assert.match(embed.fields![0].value, /🔴 \*\*ACP Daemon/);
        assert.match(embed.fields![1].value, /⚪ \*\*Local ASR:\*\* unknown/);
        assert.match(embed.fields![1].value, /🟢 \*\*Local TTS/);
        dashboard.stop();
      });

      await t.test("shows unknown when Copilot's models can't be read", async () => {
        const dashboard = new StatusDashboard({ ...options, modelsProvider: async () => null });
        const { embeds } = await dashboard.buildEmbed();
        assert.equal(cardOf(embeds, "Available Models").description, "# Available Models\n\u200b\n⚪ Unknown (Copilot's model list couldn't be read; retrying next refresh)");
        dashboard.stop();
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("never creates duplicate status boxes on transient edit failures and only reposts on 404 Unknown Message", async () => {
    let seq = 1;
    let editError: Error | null = null;
    const channelMessages: Array<{
      id: string;
      channel_id: string;
      author: { id: string; username: string; global_name: string | null; bot: boolean };
      content: string;
      timestamp: string;
      edited_timestamp: string | null;
      reply_to_message_id: null;
      attachments: never[];
      embed_count: number;
      reactions: never[];
    }> = [];
    const sentIds: string[] = [];
    const editedIds: string[] = [];
    const deletedIds: string[] = [];

    const client: StatusDashboardDiscordClient = {
      getChannel: async () => ({
        id: STATUS_CH,
        guild_id: GUILD_ID,
        name: "status",
        type: 0,
        permission_overwrites: [],
      }),
      updateChannel: async () => ({ id: STATUS_CH, guild_id: GUILD_ID, name: "status", type: 0 }),
      getMessages: async () => ({
        channel_id: STATUS_CH,
        count: channelMessages.length,
        messages: [...channelMessages].reverse(),
      }),
      sendMessage: async (_ch, content, opts) => {
        const id = `99000000000000000${seq++}`;
        sentIds.push(id);
        const msg = {
          id,
          channel_id: STATUS_CH,
          author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
          content,
          timestamp: new Date().toISOString(),
          edited_timestamp: null,
          reply_to_message_id: null,
          attachments: [] as never[],
          embed_count: opts?.embeds?.length ?? 0,
          reactions: [] as never[],
        };
        channelMessages.push(msg);
        return msg;
      },
      editMessage: async (_ch, messageId) => {
        if (editError) throw editError;
        editedIds.push(messageId);
        return {
          id: messageId,
          channel_id: STATUS_CH,
          author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
          content: "",
          timestamp: new Date().toISOString(),
          edited_timestamp: new Date().toISOString(),
          reply_to_message_id: null,
          attachments: [],
          embed_count: 1,
          reactions: [],
        };
      },
      deleteMessage: async (_ch, messageId) => {
        deletedIds.push(messageId);
        const idx = channelMessages.findIndex((m) => m.id === messageId);
        if (idx >= 0) channelMessages.splice(idx, 1);
        return { deleted: true as const, channel_id: STATUS_CH, message_id: messageId };
      },
    };

    const dash = new StatusDashboard({
      channelId: STATUS_CH,
      refreshIntervalMs: 60_000,
      client,
      usageProvider: async () => ({ local: null, quota: null }),
      modelsProvider: async () => null,
      providers: {
        getHttpUptimeSeconds: () => 10,
        getActiveMcpSessions: () => 0,
        getGatewayStatus: () => ({
          state: "connected",
          connected: true,
          bot_user: { id: BOT_ID, username: "Teto", global_name: null },
          uptime_seconds: 10,
          buffered_events: 0,
          buffered_mentions: 0,
          last_event_at: null,
          reconnect_count: 0,
          last_error: null,
        }),
        getBridgeStatus: () => ({
          enabled: true,
          acp_daemon: { url: "http://127.0.0.1:9" },
          acp_connected: true,
          acp_pid: 1,
          session_id: "sess-1",
          model: "gemini-4-neon",
          reasoning_effort: null,
          context_tier: null,
          allow_all: true,
          busy: false,
          queue_length: 0,
          processed_count: 0,
          last_run_at: null,
          last_error: null,
          mentions_only: true,
          allowed_user_count: 0,
          users: [],
        }),
        getThreadSessions: () => [],
        getSessionsByUser: () => ({}),
        getThreadRuntimeStatus: () => null,
        getVoiceStatus: () => ({
          enabled: false,
          connected_guilds: 0,
          asr_model: "",
          tts_model: "",
          tts_voice: "",
          debug_dir: "",
          recent_recordings: 0,
          sessions: [],
        }),
      },
    });

    await dash.start();
    assert.equal(sentIds.length, 1);
    const firstId = sentIds[0];

    // 1. Transient timeout (status 0) must keep statusMessageId and NOT repost
    editError = new DiscordApiError("Discord API request timed out after 15000ms", { status: 0 });
    await dash.refresh(true);
    assert.equal(sentIds.length, 1);
    assert.equal(dash.currentStatusMessageId, firstId);

    // 2. Transient 502 error also keeps statusMessageId and does NOT repost
    editError = new DiscordApiError("Bad Gateway", { status: 502 });
    await dash.refresh(true);
    assert.equal(sentIds.length, 1);
    assert.equal(dash.currentStatusMessageId, firstId);

    // 3. Once network recovers, edits the exact same message in place
    editError = null;
    await dash.refresh(true);
    assert.equal(sentIds.length, 1);
    assert.deepEqual(editedIds, [firstId]);

    // 4. Actual 404 / 10008 Unknown Message (e.g. message deleted) clears ID and cleanly reposts once
    channelMessages.length = 0;
    editError = new DiscordApiError("Unknown Message", { status: 404, code: 10008 });
    await dash.refresh(true);
    assert.equal(sentIds.length, 2);
    assert.equal(dash.currentStatusMessageId, sentIds[1]);

    // 5. If two duplicate embeds somehow exist when starting fresh, reconcile adopts newest and deletes the older one
    channelMessages.push({
      id: "990000000000000099",
      channel_id: STATUS_CH,
      author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
      content: "",
      timestamp: new Date().toISOString(),
      edited_timestamp: null,
      reply_to_message_id: null,
      attachments: [],
      embed_count: 1,
      reactions: [],
    });
    editError = null;
    const dash2 = new StatusDashboard({
      channelId: STATUS_CH,
      refreshIntervalMs: 60_000,
      client,
      usageProvider: async () => ({ local: null, quota: null }),
      modelsProvider: async () => null,
      providers: {
        getHttpUptimeSeconds: () => 20,
        getActiveMcpSessions: () => 0,
        getGatewayStatus: () => ({
          state: "connected",
          connected: true,
          bot_user: { id: BOT_ID, username: "Teto", global_name: null },
          uptime_seconds: 20,
          buffered_events: 0,
          buffered_mentions: 0,
          last_event_at: null,
          reconnect_count: 0,
          last_error: null,
        }),
        getBridgeStatus: () => ({
          enabled: true,
          acp_daemon: { url: "http://127.0.0.1:9" },
          acp_connected: true,
          acp_pid: 1,
          session_id: "sess-1",
          model: "gemini-4-neon",
          reasoning_effort: null,
          context_tier: null,
          allow_all: true,
          busy: false,
          queue_length: 0,
          processed_count: 0,
          last_run_at: null,
          last_error: null,
          mentions_only: true,
          allowed_user_count: 0,
          users: [],
        }),
        getThreadSessions: () => [],
        getSessionsByUser: () => ({}),
        getThreadRuntimeStatus: () => null,
        getVoiceStatus: () => ({
          enabled: false,
          connected_guilds: 0,
          asr_model: "",
          tts_model: "",
          tts_voice: "",
          debug_dir: "",
          recent_recordings: 0,
          sessions: [],
        }),
      },
    });
    await dash2.refresh(true);
    assert.equal(sentIds.length, 2, "Should adopt existing embed instead of posting a 3rd");
    assert.equal(dash2.currentStatusMessageId, "990000000000000099");
    assert.ok(deletedIds.includes(sentIds[1]), "Should delete older duplicate status embed");
    assert.equal(channelMessages.length, 1);

    dash.stop();
    dash2.stop();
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
      `${emojiMap.get("co_gemini")}${emojiMap.get("eff_high")}${emojiMap.get("ctx_long")} **Neon 4**`,
    );

    const unknownBadge = formatModelBadge({
      model: "deepseek-r2",
      reasoningEffort: "turbo_future",
      contextTier: "mega_future",
      emojiMap,
    });
    assert.equal(
      unknownBadge,
      `${emojiMap.get("co_unknown")}${emojiMap.get("eff_unknown")}${emojiMap.get("ctx_unknown")} **Deepseek R2**`,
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
