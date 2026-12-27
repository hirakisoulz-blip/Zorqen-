// Server-side result projection for app execution (Stage 3D).
//
// Provider output is untrusted and often carries more than a chat needs:
// raw MIME payloads, base64 bodies, transport headers, DKIM signatures and
// internal IDs. This module turns one provider result into a small, plain
// object that keeps only what a person needs to understand the result.
//
// Rules:
// - Projection is the privacy boundary. It is server code, not a prompt.
// - A toolkit profile names its projector. A toolkit without one keeps the
//   old generic behaviour, so a new app is never blocked by this module.
// - Only named fields are copied. Nothing else reaches the model.
// - Every string is cleaned (HTML removed, whitespace collapsed) and clipped.
// - No logging, no provider call and no execution here.
//
// The output is still untrusted data: the model must treat it as data.

/** How many list items one Gmail search may return to the model. */
export const MAX_PROJECTED_MESSAGES = 10;

/** Longest sender name kept in a list. */
export const MAX_PROJECTED_FROM = 80;

/** Longest subject kept. */
export const MAX_PROJECTED_SUBJECT = 160;

/** Longest preview kept for one list item. */
export const MAX_PROJECTED_PREVIEW = 240;

/** Longest plain-text body kept for one full message read. */
export const MAX_PROJECTED_BODY = 2000;

/** Longest date text kept. */
const MAX_PROJECTED_DATE = 40;

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as UnknownRecord;
}

/** Read the first own value that is not undefined or null. */
function pick(source: unknown, keys: string[]): unknown {
  const record = asRecord(source);
  if (!record) return undefined;
  for (const key of keys) {
    if (Object.hasOwn(record, key)) {
      const value = record[key];
      if (value !== undefined && value !== null && value !== "") return value;
    }
  }
  return undefined;
}

/** Turn any value into a short, plain string. */
function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

/**
 * Remove HTML, entities and repeated whitespace from one string.
 *
 * Only a real tag name starts a match. Plain text such as "price < 100 and
 * > 50" has no tag name after the bracket, so it is kept unchanged. A stray
 * bracket never turns the rest of a sentence into a tag.
 */
export function plainText(value: unknown): string {
  const raw = asText(value);
  if (!raw) return "";
  const text = raw
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[a-zA-Z/][^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'");
  return text.replace(/\s+/g, " ").trim();
}

/** Cut one string at a word boundary and mark the cut. */
export function clipText(value: unknown, limit: number): string {
  const text = asText(value);
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const lastSpace = cut.lastIndexOf(" ");
  const head = lastSpace > limit / 2 ? cut.slice(0, lastSpace) : cut;
  return `${head.trimEnd()}…`;
}

/** Keep only a display name, or the address when there is no name. */
export function senderName(value: unknown): string {
  const raw = asText(value).replace(/\s+/g, " ").trim();
  if (!raw) return "";
  const angled = /^"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(raw);
  if (angled) {
    const name = (angled[1] ?? "").trim();
    return clipText(name || (angled[2] ?? "").trim(), MAX_PROJECTED_FROM);
  }
  return clipText(raw, MAX_PROJECTED_FROM);
}

/** Normalise a date value to a short ISO string when it can be parsed. */
export function shortDate(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    const millis = value < 100_000_000_000 ? value * 1000 : value;
    const date = new Date(millis);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
    return "";
  }
  const text = asText(value).trim();
  if (!text) return "";
  const parsed = new Date(text);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  return clipText(text, MAX_PROJECTED_DATE);
}

/** Keep only entries that are real records, never strings or numbers. */
function objectRows(list: unknown[]): unknown[] {
  return list.filter((entry) => asRecord(entry) !== null);
}

/** Find the list of message records in a provider result. */
function messageRows(data: unknown): unknown[] {
  if (Array.isArray(data)) return objectRows(data);
  const record = asRecord(data);
  if (!record) return [];
  for (const key of ["messages", "emails", "items"]) {
    const value = record[key];
    if (Array.isArray(value)) return objectRows(value);
  }
  const nested = asRecord(record.data);
  if (nested) {
    for (const key of ["messages", "emails", "items"]) {
      const value = nested[key];
      if (Array.isArray(value)) return objectRows(value);
    }
  }
  return [];
}

/** Find the one message record in a single-message result. */
function singleMessage(data: unknown): unknown {
  if (Array.isArray(data)) return messageRows(data)[0];
  const record = asRecord(data);
  if (!record) return undefined;
  const message = record.message;
  if (asRecord(message)) return message;
  const nested = asRecord(record.data);
  if (nested && asRecord(nested.message)) return nested.message;
  const rows = messageRows(data);
  if (rows.length > 0) return rows[0];
  if (pick(record, ["messageId", "id", "threadId", "subject"])) return record;
  return undefined;
}

/** Read the best short preview from one message record. */
function previewOf(row: unknown): string {
  const preview = asRecord(pick(row, ["preview"]));
  if (preview) {
    const body =
      asText(preview.body) || asText(preview.snippet) || asText(preview.text);
    if (body) return clipText(plainText(body), MAX_PROJECTED_PREVIEW);
  }
  for (const key of ["snippet", "previewText", "messageText", "text", "body"]) {
    const value = pick(row, [key]);
    if (typeof value === "string" && value.trim()) {
      return clipText(plainText(value), MAX_PROJECTED_PREVIEW);
    }
  }
  return "";
}

/** Read the best plain-text body from one message record. */
function bodyOf(row: unknown): string {
  for (const key of ["messageText", "bodyText", "plainText", "text"]) {
    const value = pick(row, [key]);
    if (typeof value === "string" && value.trim()) {
      return clipText(plainText(value), MAX_PROJECTED_BODY);
    }
  }
  const html = pick(row, ["messageHtml", "html", "bodyHtml"]);
  if (typeof html === "string" && html.trim()) {
    return clipText(plainText(html), MAX_PROJECTED_BODY);
  }
  const body = pick(row, ["body", "snippet"]);
  if (typeof body === "string" && body.trim()) {
    return clipText(plainText(body), MAX_PROJECTED_BODY);
  }
  return "";
}

/** One list item: references, sender, subject, date and a short preview. */
function messageSummary(row: unknown): UnknownRecord {
  return {
    messageId: clipText(
      asText(pick(row, ["messageId", "id", "mid"])).trim(),
      200
    ),
    threadId: clipText(
      asText(pick(row, ["threadId", "thread_id"])).trim(),
      200
    ),
    from: senderName(pick(row, ["sender", "from", "fromEmail", "senderEmail"])),
    subject: clipText(
      plainText(pick(row, ["subject", "subjectLine"])),
      MAX_PROJECTED_SUBJECT
    ),
    date: shortDate(
      pick(row, ["messageTimestamp", "internalDate", "date", "timestamp"])
    ),
    preview: previewOf(row)
  };
}

/** Label names only. Label IDs stay on the server. */
function labelNames(data: unknown): string[] {
  const record = asRecord(data);
  const nested = asRecord(record?.data);
  const list =
    (Array.isArray(record?.labels) ? record?.labels : undefined) ??
    (Array.isArray(nested?.labels) ? nested?.labels : undefined) ??
    (Array.isArray(data) ? data : []);
  const names: string[] = [];
  for (const entry of list) {
    const name =
      typeof entry === "string"
        ? entry
        : asText(pick(entry, ["name", "labelName", "displayName"]));
    const clean = clipText(plainText(name), 80);
    if (clean && !names.includes(clean)) names.push(clean);
    if (names.length >= 50) break;
  }
  return names;
}

/**
 * Project one Gmail result.
 *
 * An action this projector does not know never returns raw provider data.
 * It becomes a short note, so a future read action cannot leak by accident.
 * The function never throws: a result it cannot read becomes a safe object
 * instead of an error the model cannot explain.
 */
export function projectGmailResult(toolSlug: string, data: unknown): unknown {
  try {
    if (toolSlug === "GMAIL_FETCH_EMAILS") {
      const rows = messageRows(data);
      const kept = rows.slice(0, MAX_PROJECTED_MESSAGES);
      return {
        messages: kept.map(messageSummary),
        count: kept.length,
        hasMore: rows.length > kept.length
      };
    }

    if (toolSlug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") {
      const row = singleMessage(data);
      if (!row) return { message: null };
      return { ...messageSummary(row), body: bodyOf(row) };
    }

    if (toolSlug === "GMAIL_GET_PROFILE") {
      const record = asRecord(data);
      const nested = asRecord(record?.data) ?? record;
      return {
        emailAddress: clipText(
          asText(pick(nested, ["emailAddress", "email"])).trim(),
          120
        )
      };
    }

    if (toolSlug === "GMAIL_LIST_LABELS") {
      return { labels: labelNames(data) };
    }

    return { note: "This result was not shown in a safe form." };
  } catch {
    return { note: "This result could not be read in a safe form." };
  }
}
