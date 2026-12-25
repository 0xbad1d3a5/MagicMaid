import type { AcpTurnSummary, AcpWorkerState } from "../acp/acp-daemon-protocol.js";
import { RemoteAcpClient, type AcpDaemonClient } from "../acp/remote-acp-client.js";
import type { Outbox } from "../replies/outbox.js";
import type { ScheduledRuns } from "../scheduler/scheduled-runs.js";
import type { VoiceCoordinator } from "../voice/voice-coordinator.js";
import type { Chat } from "./chat.js";
import type { Chats } from "./chats.js";
import type { SideQuestions } from "./side-questions.js";
import type { TurnRunner } from "./turn-runner.js";
import type { Workers } from "./workers.js";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface ReattacherDeps {
  readonly daemon: AcpDaemonClient;
  readonly chats: Chats;
  readonly workers: Workers;
  readonly voice: VoiceCoordinator;
  readonly questions: SideQuestions;
  readonly turns: TurnRunner;
  readonly outbox: Outbox;
  readonly schedules: ScheduledRuns;
  isStopped(): boolean;
  log(message: string): void;
}

/** After a restart: carries on with whatever the previous process left running in the Copilot manager. */
export class Reattacher {
  private readonly createdAtMs = Date.now();
  private readonly following = new Set<string>();
  /** Messages whose reply was picked up. The manager may not know yet which progress message belongs to one. */
  readonly resumedMessageIds = new Set<string>();
  private inFlight: Promise<number> | null = null;
  /** True once the manager was reached, so it's known which progress messages are still in use. */
  synced = false;

  constructor(private readonly deps: ReattacherDeps) {}

  /** Returns how many turns were picked up. */
  run(): Promise<number> {
    this.inFlight ??= this.reattach().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async reattach(): Promise<number> {
    const { daemon, log } = this.deps;
    let workers: AcpWorkerState[];
    let turns: AcpTurnSummary[];
    try {
      workers = await daemon.listWorkers();
      for (const worker of workers) this.syncWorker(worker);
      turns = await daemon.listPendingTurns();
    } catch (err) {
      log(`Couldn't ask the Copilot manager what is still running: ${errorText(err)}`);
      return 0;
    }

    for (const { workerKey } of workers) {
      // An `!ask` that was answered right before the restart, or something the previous process was waiting for.
      const answered = workerKey.startsWith("ask:") && !turns.some((turn) => turn.workerKey === workerKey);
      if (answered || this.deps.workers.isAbandoned(workerKey)) void daemon.deleteWorker(workerKey).catch(() => {});
    }

    let resumed = 0;
    for (const turn of turns) {
      // Turns started since then belong to this process, which is already following them.
      if (this.deps.isStopped() || this.following.has(turn.turnId) || turn.startedAtMs >= this.createdAtMs) continue;
      if (this.resume(turn)) resumed += 1;
    }
    this.synced = true;
    return resumed;
  }

  private syncWorker(state: AcpWorkerState): void {
    const { chats, voice } = this.deps;
    if (state.workerKey.startsWith("voice:")) {
      if (state.connected) voice.syncWorker(state);
      return;
    }
    // A thread without a running process doesn't need its chat opened.
    const chat = chats.byKey(state.workerKey, state.connected);
    if (!chat) return;
    if (chat.worker instanceof RemoteAcpClient) chat.worker.syncFromWorkerState(state);
    if (!state.busy) chat.closeWhenUnused();
  }

  private resume(turn: AcpTurnSummary): boolean {
    const { daemon, chats, outbox, questions, turns } = this.deps;
    const meta = turn.metadata;
    if (!meta?.userId || !meta.channelId || !meta.triggerMessageId) {
      // Not from a Discord message, such as fast voice. Nobody waits for it any more.
      if (turn.status !== "running") void daemon.ackTurn(turn.turnId).catch(() => {});
      return false;
    }
    if (!chats.people.has(meta.userId)) return false;

    this.resumedMessageIds.add(meta.triggerMessageId);
    // It's still being answered, so its progress message isn't a leftover.
    const claim = () => {
      const { progressMessageId, channelId, userId, triggerMessageId } = meta;
      if (progressMessageId) outbox.owed.track(progressMessageId, { channelId, userId, replyTo: triggerMessageId });
    };
    let work: Promise<void>;
    if (meta.sideQuestion) {
      claim();
      work = questions.resume(turn);
    } else {
      const chat: Chat | null = chats.byKey(turn.workerKey, true);
      if (!chat) {
        this.deps.log(`Dropped a reply for ${turn.workerKey}: the chat no longer exists.`);
        void daemon.deleteWorker(turn.workerKey).catch(() => {});
        return false;
      }
      claim();
      chats.alreadyRunning(meta.triggerMessageId);
      this.deps.log(
        `Reattaching ACP daemon turn ${turn.turnId.slice(0, 8)} (${turn.status}) for user=${meta.userId} channel=${meta.channelId}`,
      );
      // Right away, so the scheduler doesn't start the task again while this waits for its turn.
      if (meta.scheduledContext) this.deps.schedules.resumed(meta.scheduledContext, meta.triggerMessageId);
      work = chat.occupy(() => turns.resume(chat, turn));
    }
    this.following.add(turn.turnId);
    void work.catch((err) => this.deps.log(`Couldn't finish a reply from before the restart: ${errorText(err)}`))
      .finally(() => this.following.delete(turn.turnId));
    return true;
  }
}
