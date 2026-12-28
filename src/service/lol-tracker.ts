import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ChatTokens } from "../access/chat-tokens.js";
import { getProjectRoot } from "../core/paths.js";
import type { DesktopProgram } from "../desktop/connection.js";
import type { Desktop } from "../desktop/desktop.js";

const NAME = "LoL tracker";
const CHANNEL_ARG = "--channel-id";
/** The tracker's own exit code for this. The helper forgets what it started when it reloads. */
const ALREADY_RUNNING = 17;
const FOLDER = path.join(getProjectRoot(), "plugins", "lol-tracker");

/** The tracker needs the game window, so the desktop helper runs it. */
export class LolTracker {
  constructor(
    private readonly tokens: ChatTokens,
    private readonly desktop: Pick<Desktop, "start" | "list" | "whenEnded">,
    private readonly report: (channelId: string, text: string) => void,
  ) {}

  /** `channelId` is where the tracker posts its callouts. */
  async start(channelId: string | null): Promise<{ started: true; channel_id: string | null }> {
    if (await this.running()) throw new Error("The tracker is already running.");
    const tracker = await this.desktop.start({
      name: NAME,
      program: path.join(getProjectRoot(), ".data", ".venv", "Scripts", "pythonw.exe"),
      args: [
        path.join(FOLDER, "lol_minimap_tracker.py"),
        ...["--interval", "0.05", "--confirm-frames", "2", "--announce-voice", "--announce-chat"],
        ...(channelId ? [CHANNEL_ARG, channelId] : []),
      ],
      input: `${this.tokens.issueService("lol-tracker")}\n`,
    });
    void this.watch(tracker);
    return { started: true, channel_id: channelId };
  }

  stop(): { stopping: true } {
    const dir = path.join(FOLDER, ".data", "lol-tracker");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "STOP"), "");
    return { stopping: true };
  }

  /** Keeps an eye on a tracker that was started before Teto restarted. */
  async resume(): Promise<void> {
    const tracker = await this.running().catch(() => undefined);
    if (tracker) await this.watch(tracker);
  }

  private async running(): Promise<DesktopProgram | undefined> {
    return (await this.desktop.list()).find((program) => program.name === NAME && program.running);
  }

  /** Reports a tracker that ended without being told to. */
  private async watch(tracker: DesktopProgram): Promise<void> {
    const ended = await this.desktop.whenEnded(tracker.id).catch(() => null);
    const channel = tracker.args.indexOf(CHANNEL_ARG);
    if (channel === -1 || ended?.exit_code === 0 || ended?.stop_requested) return;
    let text = "⚠️ I can't tell if the LoL tracker is still running, because the desktop helper closed.";
    if (ended?.exit_code === ALREADY_RUNNING) text = "⚠️ The LoL tracker is already running, so I didn't start another one.";
    else if (ended) text = `⚠️ The LoL tracker stopped unexpectedly (exit code ${ended.exit_code ?? "unknown"}). \`tracker.log\` may say why.`;
    this.report(tracker.args[channel + 1], text);
  }
}
