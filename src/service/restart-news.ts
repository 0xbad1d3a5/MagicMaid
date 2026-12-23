import type { RestartNews } from "./lifecycle.js";

/** The message about a restart in the main channel. */
export function describeRestart(news: RestartNews, userIds: readonly string[]): string {
  const everyone = userIds.map((id) => `<@${id}>`).join(" ");
  const time = (ms: number, style: string) => `<t:${Math.floor(ms / 1000)}:${style}>`;
  let title: string;
  let details: string;
  if (news.kind === "back") {
    title = `🔌 **Teto is back online** · ${everyone}`;
    details = `Offline for about ${Math.round((Date.now() - news.since) / 3_600_000)} hours, since ${time(news.since, "f")}. If a message didn't get an answer, please send it again`;
  } else if (news.kind === "waiting") {
    title = `🔄 **Full restart waiting** · ${everyone}`;
    details = `Please hold off on new requests until it's done. Cancels at ${time(news.until, "t")} if chats are still busy`;
  } else if (news.kind === "cancelled") {
    title = "⚠️ **Full restart cancelled**";
    details = news.cause;
  } else {
    title = news.mode === "full" ? "✅ **Full restart done**" : "✅ **Teto quick restarted**";
    details = `Messages sent around ${time(Date.now(), "T")} may be lost`;
  }
  // The invisible space after "@" keeps a reason from pinging anyone.
  const reason = news.reason?.replace(/\s+/g, " ").trim().slice(0, 300).replace(/@/g, "@\u200b");
  return [title, ...(reason ? [`Reason: ${reason}`] : []), `-# ${details}`].join("\n");
}
