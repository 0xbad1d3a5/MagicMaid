import type { DiscordEventRecord } from "../discord/events.js";
import type { Person } from "../bridge/chat.js";
import type { PersistedThreadSession } from "../bridge/store.js";
import { can, type Action, type Actor, type Operation } from "../access/policy.js";

export interface CommandCall {
  actor: Actor;
  event: DiscordEventRecord;
  /** The sender. */
  person: Person;
  /** The thread the command was sent in, or null in main chat. */
  threadEntry: PersistedThreadSession | null;
  /** Everything after the command, subcommand and mentioned person. */
  args: string;
  /** Who the command is about: the person mentioned, otherwise the sender. */
  targetUserId: string;
  targeted: boolean;
  botUserId?: string | null;
}

export interface CommandRoute extends Operation<CommandCall, void | Promise<void>> {
  /** The text a message replies to is part of this command's input. */
  usesQuotedMessage?: boolean;
  /** Takes free text, which may contain mentions. */
  takesText?: boolean;
}

/** A usage string to show instead of running, or "message" when the text is an ordinary chat message. */
type Picked = { route: CommandRoute; args: string } | { usage: string } | "message";

export interface Command {
  names: readonly [string, ...string[]];
  help?: { section: "chat" | "manage" | "voice"; text: string; action: Action };
  /** A mention right after the command name makes the command about that person. */
  targetable?: boolean;
  /** Also works in the text chat of the voice channel Teto is in. */
  inVoiceChat?: boolean;
  routes: readonly CommandRoute[];
  pick(args: string, inThread: boolean, targeted: boolean, inVoiceChat: boolean): Picked;
}

export interface CommandMatch {
  command: Command;
  route: CommandRoute | null;
  usage: string | null;
  args: string;
  targetUserId: string | null;
}

/** What commands do. The bridge implements these; permissions are decided before any of them runs. */
export interface CommandHost {
  help(call: CommandCall): void;
  model(call: CommandCall): void;
  instructions(call: CommandCall, action: "show" | "set" | "clear"): Promise<void>;
  stop(call: CommandCall): void;
  reset(call: CommandCall): void;
  rewind(call: CommandCall): void;
  openThread(call: CommandCall): Promise<void>;
  /** `args` is the thread's ID, or empty for the one the command is in. */
  deleteThread(call: CommandCall): Promise<void>;
  openSandbox(call: CommandCall): Promise<void>;
  resetSandbox(call: CommandCall): void;
  ask(call: CommandCall): void;
  say(call: CommandCall): Promise<void>;
  queueMessage(call: CommandCall): void;
  manageQueue(call: CommandCall, clear: boolean): Promise<void>;
  listJobs(call: CommandCall, scope: "own" | "here" | "all"): Promise<void>;
  jobLog(call: CommandCall): Promise<void>;
  releaseJob(call: CommandCall): Promise<void>;
  stopJob(call: CommandCall): Promise<void>;
  createSchedule(call: CommandCall): void;
  listSchedules(call: CommandCall, scope: "own" | "here" | "all"): Promise<void>;
  inspectSchedule(call: CommandCall): Promise<void>;
  runSchedule(call: CommandCall, optimize: boolean): Promise<void>;
  deleteSchedule(call: CommandCall): Promise<void>;
  pin(call: CommandCall, pin: boolean): Promise<void>;
  nuke(call: CommandCall): Promise<void>;
  restart(call: CommandCall, mode: "quick" | "full"): Promise<void>;
  voice(call: CommandCall, command: string): Promise<void>;
  threadOwner(id: string): string | null;
  jobOwner(id: string): string | null;
  scheduleOwner(id: string): string | null;
  /** The connected camera's owner, or null when no camera is connected. */
  cameraOwner(guildId: string): string | null;
}

const target = (call: CommandCall) => call.targetUserId;

function route(
  action: Action,
  run: CommandRoute["run"],
  options: Partial<Pick<CommandRoute, "owner" | "item" | "usesQuotedMessage" | "takesText">> = {},
): CommandRoute {
  return { action, owner: target, run, ...options };
}

/** Matches only the bare command, so "!stop doing that" stays an ordinary message. */
function bare(only: CommandRoute): Pick<Command, "routes" | "pick"> {
  return { routes: [only], pick: (args) => (args ? "message" : { route: only, args }) };
}

const MISPLACED_MENTION = "Nothing changed. To act on someone, put `@name` right after the command, e.g. `!queue @name clear`.";
const startsWithMention = (text: string) => /^(?:user\s+)?<@!?\d+>/i.test(text);

/** First word picks the subcommand; `""` is the default when there is none. */
function subcommands(
  table: Record<string, CommandRoute>,
  usage: string | ((word: string) => string),
  takes: Record<string, "id" | "text" | "here"> = {},
): Pick<Command, "routes" | "pick"> {
  return {
    routes: Array.from(new Set(Object.values(table))),
    pick: (args) => {
      const word = /^\S*/.exec(args)![0].toLowerCase();
      const found = Object.hasOwn(table, word) ? table[word] : undefined;
      const rest = args.slice(word.length).trim();
      if (found && startsWithMention(rest)) return { usage: MISPLACED_MENTION };
      const kind = Object.hasOwn(takes, word) ? takes[word] : undefined;
      // Leftover text means the request was misread, so nothing runs.
      const fits = kind === "text" || (kind === "id" ? /^\S+$/.test(rest) : !rest || (kind === "here" && rest.toLowerCase() === "here"));
      if (!found || !fits) return { usage: typeof usage === "string" ? usage : usage(word) };
      return { route: found, args: rest };
    },
  };
}

const JOBS_USAGE =
  "Usage: `!jobs [here]` · `!jobs log <id>` · `!jobs release <id>` · `!jobs stop <id>`";

const SCHEDULE_HELP = [
  "**⏰ Schedule Commands**",
  "• `!schedule` *(or `!schedule list`)* — List your active schedules (`!schedule list here` for this channel or thread)",
  "• `!schedule create <request>` — Create one in natural language (e.g. `!schedule create every weekday at 8am check server status`)",
  "• `!schedule delete <id>` *(aliases: `cancel`, `rm`)* — Delete a schedule (auto-unpins its thread when it was the last one)",
  "• `!schedule run <id>` — Trigger a schedule immediately",
  "• `!schedule inspect <id>` — Show automation, recent runs and inference cost",
  "• `!schedule optimize <id>` — Run and review a recurring prompt now",
].join("\n");

export function createCommands(host: CommandHost): Command[] {
  const byId = (item: string, owner: (id: string) => string | null) => ({
    item,
    owner: (call: CommandCall) => owner(call.args.split(/\s+/)[0]),
  });
  const job = byId("background job", (id) => host.jobOwner(id));
  const schedule = byId("schedule", (id) => host.scheduleOwner(id));

  const model = {
    view: route("model.view", (c) => host.model(c)),
    change: route("model.change", (c) => host.model(c)),
  };
  const instructions = {
    show: route("instructions.view", (c) => host.instructions(c, "show")),
    set: route("instructions.change", (c) => host.instructions(c, "set"), { takesText: true }),
    clear: route("instructions.change", (c) => host.instructions(c, "clear")),
  };
  const reset = route("chat.reset", (c) => host.reset(c));
  const openSandbox = route("sandbox.open", (c) => host.openSandbox(c), { usesQuotedMessage: true, takesText: true });
  const resetSandbox = route("sandbox.reset", (c) => host.resetSandbox(c));
  const queue = {
    send: route("chat.queue", (c) => host.queueMessage(c), { usesQuotedMessage: true, takesText: true }),
    list: route("queue.view", (c) => host.manageQueue(c, false)),
    clear: route("queue.clear", (c) => host.manageQueue(c, true)),
  };
  const jobs = {
    list: route("jobs.view", (c) => host.listJobs(c, c.args.toLowerCase() === "here" ? "here" : "own")),
    all: route("jobs.viewAll", (c) => host.listJobs(c, "all")),
    log: route("jobs.view", (c) => host.jobLog(c), job),
    release: route("jobs.release", (c) => host.releaseJob(c), job),
    stop: route("jobs.stop", (c) => host.stopJob(c), job),
  };
  const schedules = {
    list: route("schedule.view", (c) => host.listSchedules(c, c.args.toLowerCase() === "here" ? "here" : "own")),
    all: route("schedule.viewAll", (c) => host.listSchedules(c, "all")),
    create: route("schedule.create", (c) => host.createSchedule(c), { usesQuotedMessage: true, takesText: true }),
    inspect: route("schedule.view", (c) => host.inspectSchedule(c), schedule),
    run: route("schedule.run", (c) => host.runSchedule(c, false), schedule),
    optimize: route("schedule.run", (c) => host.runSchedule(c, true), schedule),
    delete: route("schedule.delete", (c) => host.deleteSchedule(c), schedule),
  };
  const nuke = {
    channel: route("channel.nuke", (c) => host.nuke(c)),
    thread: route("thread.nuke", (c) => host.nuke(c), { owner: (c) => c.threadEntry?.owner_user_id }),
  };
  const camera = {
    pair: route("camera.pair", (c) => host.voice(c, "!camera")),
    status: route("camera.status", (c) => host.voice(c, "!camera status")),
    // With no camera connected there is nothing to protect; the reply just says so.
    disconnect: route("camera.disconnect", (c) => host.voice(c, "!camera stop"), {
      owner: (c) => host.cameraOwner(c.event.guild_id) ?? c.actor.userId,
    }),
  };

  /** `list all` and `all` mean the same thing. */
  const withListAll = (base: Pick<Command, "routes" | "pick">, all: CommandRoute) => ({
    routes: base.routes,
    pick: (args: string, ...where: [inThread: boolean, targeted: boolean, inVoiceChat: boolean]): Picked =>
      /^list\s+all$/i.test(args) ? { route: all, args: "" } : base.pick(args, ...where),
  });

  return [
    {
      names: ["help", "commands"],
      inVoiceChat: true,
      ...bare(route("help.view", (c) => host.help(c))),
    },
    {
      names: ["model", "models"],
      targetable: true,
      help: {
        section: "chat",
        action: "model.change",
        text: "`!model [name] [effort] [tier]` — View or switch this chat's model (main chat = default for new threads). `!model reset` · `!model refresh`",
      },
      routes: Object.values(model),
      pick: (args) => ({ route: args ? model.change : model.view, args }),
    },
    {
      names: ["instructions"],
      targetable: true,
      help: {
        section: "chat",
        action: "instructions.change",
        text: "`!instructions [set <text>|clear]` — Custom system instructions for all your chats",
      },
      ...subcommands({ "": instructions.show, ...instructions }, "Usage: `!instructions` · `!instructions set <text>` · `!instructions clear`", { set: "text" }),
    },
    {
      names: ["stop", "cancel"],
      targetable: true,
      help: {
        section: "chat",
        action: "chat.stop",
        text: "`!stop` *(or `!cancel`)* — Stop the active turn or background wait; keep the queue",
      },
      ...bare(route("chat.stop", (c) => host.stop(c))),
    },
    {
      names: ["queue"],
      targetable: true,
      help: {
        section: "chat",
        action: "chat.queue",
        text: "`!queue <msg>` — Run after the current request is fully answered. `!queue list` · `!queue clear`",
      },
      routes: Object.values(queue),
      pick: (args, _inThread, targeted) => {
        const word = args.toLowerCase() || (targeted ? "list" : "");
        if (word === "list" || word === "clear") return { route: queue[word], args: "" };
        if (targeted) {
          return { usage: "You can't add to someone else's queue, only use `!queue @name` or `!queue @name clear`. To queue your own message, start it with a word instead of the mention." };
        }
        if (/^(?:list|clear)\s/.test(word) && startsWithMention(word.replace(/^\S+\s+/, ""))) return { usage: MISPLACED_MENTION };
        return { route: queue.send, args };
      },
    },
    {
      names: ["ask", "btw"],
      help: {
        section: "chat",
        action: "chat.ask",
        text: "`!ask <question>` *(or `!btw`)* — Quick tool-free side question, without interrupting or adding to history",
      },
      ...(() => {
        const only = route("chat.ask", (c) => host.ask(c), { usesQuotedMessage: true });
        return { routes: [only], pick: (args: string): Picked => ({ route: only, args }) };
      })(),
    },
    {
      names: ["reset"],
      targetable: true,
      help: { section: "chat", action: "chat.reset", text: "`!reset` — Start a fresh Copilot session in this chat" },
      routes: [reset, resetSandbox],
      pick: (args) => ({ route: args.toLowerCase() === "sandbox" ? resetSandbox : reset, args }),
    },
    {
      names: ["rewind"],
      help: { section: "chat", action: "chat.rewind", text: "`!rewind` — Reply to one of my answers to go back to it and forget what came after" },
      ...bare(route("chat.rewind", (c) => host.rewind(c))),
    },
    {
      names: ["sandbox"],
      targetable: true,
      help: {
        section: "chat",
        action: "sandbox.open",
        text: "`!sandbox <request>` — Work on it in a new thread that can only reach your sandbox. `!sandbox reset` recreates it (keeps your files)",
      },
      routes: [openSandbox, resetSandbox],
      pick: (args) =>
        !args
          ? { usage: "Usage: `!sandbox <request>` · `!sandbox reset`" }
          : /^reset$/i.test(args)
            ? { route: resetSandbox, args: "" }
            : { route: openSandbox, args },
    },
    {
      names: ["thread"],
      targetable: true,
      help: {
        section: "manage",
        action: "thread.open",
        text: "`!thread <title>` / `!thread delete` — A thread is a separate session that only you can use",
      },
      ...(() => {
        const open = route("thread.open", (c) => host.openThread(c), { takesText: true });
        const remove = route("thread.delete", (c) => host.deleteThread(c), {
          owner: (c) => host.threadOwner(c.args || c.event.channel_id),
        });
        return {
          routes: [open, remove],
          pick: (args: string, inThread: boolean): Picked => {
            const named = /^delete\s+<#(\d+)>$/i.exec(args);
            if (named) return { route: remove, args: named[1] };
            if (/^delete$/i.test(args) && inThread) return { route: remove, args: "" };
            // "!thread delete old files" is a title, but these are a mistake.
            if (!args || /^delete(?:\s*$|\s+<)/i.test(args)) {
              return { usage: "Usage: `!thread <title>` · `!thread delete` inside the thread · `!thread delete #thread`" };
            }
            return { route: open, args };
          },
        };
      })(),
    },
    {
      names: ["jobs"],
      targetable: true,
      help: {
        section: "manage",
        action: "jobs.view",
        text: "`!jobs [log|release|stop <id>]` — Your background jobs: list, output, stop waiting, terminate",
      },
      ...withListAll(
        subcommands(
          { "": jobs.list, ...jobs, here: { ...jobs.list, run: (c) => host.listJobs(c, "here") }, logs: jobs.log, kill: jobs.stop },
          JOBS_USAGE,
          { list: "here", log: "id", logs: "id", release: "id", stop: "id", kill: "id" },
        ),
        jobs.all,
      ),
    },
    {
      names: ["schedule", "schedules"],
      targetable: true,
      help: {
        section: "manage",
        action: "schedule.view",
        text: "`!schedule [create <request>|delete|run|inspect|optimize <id>]` — Your reminders and recurring tasks, e.g. `!schedule create ping me in 1 minute`",
      },
      ...withListAll(
        subcommands(
          { "": schedules.list, ...schedules, cancel: schedules.delete, remove: schedules.delete, rm: schedules.delete },
          (word) =>
            word === "help"
              ? SCHEDULE_HELP
              : Object.hasOwn(schedules, word) || ["cancel", "remove", "rm"].includes(word)
                ? `Usage: \`!schedule ${word} <id>\` (run \`!schedule list\` to see IDs).`
                : `Unknown \`!schedule\` subcommand \`${word.replace(/`/g, "").slice(0, 40)}\`. Use \`!schedule help\` for available commands.`,
          { list: "here", create: "text", inspect: "id", run: "id", optimize: "id", delete: "id", cancel: "id", remove: "id", rm: "id" },
        ),
        schedules.all,
      ),
    },
    {
      names: ["pin"],
      help: {
        section: "manage",
        action: "thread.pin",
        text: "`!pin` / `!unpin` — Keep a thread active and safe from `!nuke` (scheduled threads pin themselves)",
      },
      ...bare(route("thread.pin", (c) => host.pin(c, true), { owner: (c) => c.threadEntry?.owner_user_id ?? c.actor.userId })),
    },
    {
      names: ["unpin"],
      ...bare(route("thread.pin", (c) => host.pin(c, false), { owner: (c) => c.threadEntry?.owner_user_id ?? c.actor.userId })),
    },
    {
      names: ["nuke"],
      help: {
        section: "manage",
        action: "thread.nuke",
        text: "`!nuke [what to keep]` — Recreate and clear this thread with a Maid's Report summary",
      },
      routes: Object.values(nuke),
      pick: (args, inThread) => ({ route: inThread ? nuke.thread : nuke.channel, args }),
    },
    {
      names: ["restart"],
      ...(() => {
        const quick = route("teto.restart", (c) => host.restart(c, "quick"));
        const full = route("teto.restart", (c) => host.restart(c, "full"));
        return {
          routes: [quick, full],
          pick: (args: string): Picked =>
            /^full(?=\s|$)/i.test(args) ? { route: full, args: args.slice(4).trim() } : { route: quick, args },
        };
      })(),
    },
    {
      names: ["mute"],
      inVoiceChat: true,
      help: { section: "voice", action: "voice.mute", text: "`!mute` / `!unmute` — Silence or re-enable spoken replies (still listens)" },
      ...bare(route("voice.mute", (c) => host.voice(c, "!mute"))),
    },
    {
      names: ["unmute"],
      inVoiceChat: true,
      ...bare(route("voice.mute", (c) => host.voice(c, "!unmute"))),
    },
    {
      names: ["say"],
      inVoiceChat: true,
      targetable: true,
      help: { section: "voice", action: "voice.say", text: "`!say <text>` *(VC chat only)* — Speak text word for word" },
      ...(() => {
        const aloud = route("voice.say", (c) => host.voice(c, `!say ${c.args}`));
        const inChat = route("chat.say", (c) => host.say(c), { usesQuotedMessage: true, takesText: true });
        return {
          routes: [aloud, inChat],
          pick: (args: string, inThread: boolean, targeted: boolean, inVoiceChat: boolean): Picked => ({
            route: !inVoiceChat && (inThread || targeted || /^<#\d+>/.test(args)) ? inChat : aloud,
            args,
          }),
        };
      })(),
    },
    {
      names: ["camera", "vision"],
      inVoiceChat: true,
      help: { section: "voice", action: "camera.pair", text: "`!camera` / `!camera stop` — Pair or disconnect a camera" },
      ...subcommands(
        { "": camera.pair, status: camera.status, stop: camera.disconnect, off: camera.disconnect, disconnect: camera.disconnect },
        "Usage: `!camera` · `!camera status` · `!camera stop`",
      ),
    },
  ];
}

export class CommandRegistry {
  private readonly byName = new Map<string, Command>();

  constructor(readonly commands: readonly Command[]) {
    for (const command of commands) {
      for (const name of command.names) {
        if (this.byName.has(name)) throw new Error(`Duplicate command: !${name}`);
        this.byName.set(name, command);
      }
    }
  }

  /**
   * Null for anything that isn't a command, which is then an ordinary message. `inVoiceChat` is for the text chat of
   * the voice channel Teto is in, where commands are never about someone else.
   */
  match(text: string, inThread: boolean, inVoiceChat = false): CommandMatch | null {
    const found = /^!([a-z]+)(?=\s|$)/i.exec(text);
    const command = found ? this.byName.get(found[1].toLowerCase()) : undefined;
    if (!found || !command) return null;
    const args = text.slice(found[0].length).trim();
    const interpret = (rest: string, targetUserId: string | null): CommandMatch | null => {
      const picked = command.pick(rest, inThread, targetUserId !== null, inVoiceChat);
      if (picked === "message") return null;
      if ("usage" in picked) return { command, route: null, usage: picked.usage, args: rest, targetUserId };
      return { command, route: picked.route, usage: null, args: picked.args, targetUserId };
    };
    if (command.targetable && !(inVoiceChat && command.inVoiceChat)) {
      const mention = /^(?:user\s+)?<@!?(\d{17,22})>(?=\s|$)/i.exec(args);
      if (mention) return interpret(args.slice(mention[0].length).trim(), mention[1]);
      const own = interpret(args, null);
      // Anywhere else it was probably meant to name someone, so don't run the command on the sender instead.
      if (own?.route && !own.route.takesText && /<@!?\d+>/.test(args)) return { ...own, route: null, usage: MISPLACED_MENTION };
      return own;
    }
    return interpret(args, null);
  }

  /** Lists only what this person can use. */
  help(actor: Actor): string {
    const section = (name: "chat" | "manage" | "voice") =>
      this.commands.flatMap((c) =>
        c.help?.section === name && can(actor, c.help.action, actor.userId) ? [`• ${c.help.text}`] : [],
      );
    return [
      "**✦ MagicMaid Commands** *(mention me with any command or message)*",
      "",
      "**Chat**",
      ...section("chat"),
      "",
      "**Threads & Tasks**",
      ...section("manage"),
      ...(can(actor, "channel.nuke") ? ["• `!nuke` in the main channel clears it for everyone *(admins only)*"] : []),
      "",
      "**Voice** *(joins and leaves with you)*",
      ...section("voice"),
      ...(actor.role === "admin"
        ? ["", "**Admin** — Put `@name` right after `!model`, `!stop`, `!queue`, `!instructions`, `!jobs` or `!schedule` to act on that person, also inside their threads. `!say #thread|@name <text>` writes in that chat. `!jobs all` · `!schedule all` · `!restart [full] [reason]`"]
        : []),
    ].join("\n");
  }
}
