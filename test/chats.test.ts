import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Chats } from "../dist/bridge/chats.js";
import type { Person, QueueItem } from "../dist/bridge/chat.js";
import type { PersistedThreadSession } from "../dist/bridge/store.js";
import { until } from "./support/fake-copilot.ts";

const USER = "111111111111111111";
const entry = { thread_id: "222222222222222222", owner_user_id: USER } as PersistedThreadSession;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Chats that note what runs. Each item takes until `finish` is called for it. */
function setup(idleTimeoutMs = 0) {
  const events: string[] = [];
  const waiting = new Map<string, () => void>();
  const work = async (name: string) => {
    events.push(`${name} starts`);
    await new Promise<void>((resolve) => waiting.set(name, resolve));
    events.push(`${name} ends`);
  };
  const chats = new Chats({
    threads: new Map([[entry.thread_id, entry]]),
    store: { readQueuedMessages: () => [], saveQueuedMessages: () => {} },
    idleTimeoutMs,
    accessFor: (role) => ({ role }) as never,
    host: {
      run: (_chat, item) => work((item as { requestId: string }).requestId),
      mustWait: () => false,
      statusChanged: () => {},
      interrupted: () => {},
      dropped: () => {},
      createWorker: () => ({ stop: () => {} }) as never,
      saveSession: () => {},
      settled: () => {}, processEnded: () => {},
      log: () => {},
    },
  });
  chats.add({ userId: USER, role: "user" } as Person, null);
  const finish = async (name: string) => {
    await until(() => waiting.has(name), `${name} to start`);
    waiting.get(name)!();
    await until(() => events.includes(`${name} ends`), `${name} to end`);
  };
  return { chats, events, work, finish };
}

const item = (name: string): QueueItem => ({ kind: "continuation", requestId: name });

describe("Chats", () => {
  it("never runs a reply from before a restart alongside a new one", async () => {
    const { chats, events, work, finish } = setup();
    const chat = chats.main(USER);
    chat.send(item("new"));
    const resumed = chat.occupy(() => work("resumed"));
    chat.send(item("later"));
    await finish("new");
    assert.equal(chat.working, true);
    await finish("resumed");
    await resumed;
    await finish("later");
    assert.deepEqual(events, ["new starts", "new ends", "resumed starts", "resumed ends", "later starts", "later ends"]);
    await until(() => chat.idle);
  });

  it("doesn't close a thread that someone is about to use", async () => {
    const { chats, finish } = setup(100);
    chats.thread(entry).closeWhenUnused();
    await sleep(70);
    const chat = chats.thread(entry);
    await sleep(60);
    chat.send(item("handoff"));
    assert.ok(chat.worker);
    await finish("handoff");
    await until(() => chats.openThread(entry.thread_id) === undefined, "the unused thread to close");
  });
});
