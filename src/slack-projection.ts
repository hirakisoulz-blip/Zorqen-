// Server-side Slack result projection (Stage 3H).
// Slack output is untrusted. Keep only bounded channel/message display fields.
type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : null;
}

function get(source: unknown, ...keys: string[]): unknown {
  const item = record(source);
  if (!item) return undefined;
  for (const key of keys) {
    const value = item[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

function clean(value: unknown, limit = 240): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const valueText = String(value)
    .replace(/<[^>]*>/g, " ")
    .replace(
      /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
      "[email removed]"
    )
    .replace(/https?:\/\/[^\s)]+/gi, "[link removed]")
    .replace(/\s+/g, " ")
    .trim();
  if (valueText.length <= limit) return valueText;
  const cut = valueText.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  return (space > limit / 2 ? cut.slice(0, space) : cut).trimEnd() + "…";
}

function rows(data: unknown, keys: string[]): unknown[] {
  const queue: unknown[] = [data];
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 6 && queue.length; depth++) {
    const next: unknown[] = [];
    for (const node of queue) {
      if (seen.has(node)) continue;
      seen.add(node);
      if (Array.isArray(node)) return node.filter((entry) => record(entry));
      const item = record(node);
      if (!item) continue;
      for (const key of keys) {
        if (Array.isArray(item[key]))
          return (item[key] as unknown[]).filter((entry) => record(entry));
      }
      for (const key of [
        "data",
        "result",
        "response_data",
        "response",
        "payload"
      ]) {
        if (item[key] !== undefined) next.push(item[key]);
      }
    }
    queue.splice(0, queue.length, ...next);
  }
  return [];
}

function channel(row: unknown): RecordValue {
  return {
    id: clean(get(row, "id", "channel_id"), 120),
    name: clean(get(row, "name", "channel_name"), 100),
    isPrivate: get(row, "is_private", "isPrivate") === true,
    isMember: get(row, "is_member", "isMember") === true,
    purpose: clean(
      get(get(row, "purpose"), "value") ?? get(row, "purpose"),
      160
    )
  };
}

function message(row: unknown): RecordValue {
  return {
    timestamp: clean(get(row, "ts", "timestamp"), 40),
    threadTimestamp: clean(get(row, "thread_ts", "threadTs"), 40),
    channelId: clean(get(row, "channel", "channel_id", "channelId"), 120),
    user: clean(
      get(get(row, "user_profile"), "display_name", "real_name") ??
        get(row, "username", "user_name"),
      80
    ),
    text: clean(get(row, "text", "message", "content"), 1200),
    replyCount:
      typeof get(row, "reply_count", "replyCount") === "number"
        ? get(row, "reply_count", "replyCount")
        : null
  };
}

/** Project only the three approved Slack read actions; unknown results fail closed. */
export function projectSlackResult(toolSlug: string, data: unknown): unknown {
  try {
    if (toolSlug === "SLACK_FIND_CHANNELS") {
      const found = rows(data, ["channels", "conversations", "items"]);
      // This stage is deliberately public-channel-only. Private-channel rows
      // are excluded even if a provider response unexpectedly includes them.
      const publicRows = found.filter(
        (item) => get(item, "is_private", "isPrivate") === false
      );
      const kept = publicRows.slice(0, 20);
      return {
        channels: kept.map(channel),
        count: kept.length,
        hasMore: publicRows.length > kept.length
      };
    }
    if (
      toolSlug === "SLACK_FETCH_CONVERSATION_HISTORY" ||
      toolSlug === "SLACK_FETCH_MESSAGE_THREAD_FROM_A_CONVERSATION"
    ) {
      const found = rows(data, ["messages", "replies", "items"]);
      const kept = found.slice(0, 20);
      return {
        messages: kept.map(message),
        count: kept.length,
        hasMore: found.length > kept.length
      };
    }
    return { note: "This result was not shown in a safe form." };
  } catch {
    return { note: "This result could not be read in a safe form." };
  }
}
