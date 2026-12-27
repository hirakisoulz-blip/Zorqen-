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
//
// Stage 3E adds the Google Calendar projector (`projectGoogleCalendarResult`)
// next to the Gmail one. Each toolkit keeps its own projector; the execution
// core does not know either app.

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

// ── Google Calendar (Stage 3E) ────────────────────────────────────────

/** How many events one calendar list may return to the model. */
export const MAX_PROJECTED_EVENTS = 10;

/** Longest event or calendar title kept. */
export const MAX_PROJECTED_EVENT_TITLE = 160;

/** Longest location kept. */
export const MAX_PROJECTED_EVENT_LOCATION = 120;

/** Longest plain-text event description kept for one event read. */
export const MAX_PROJECTED_EVENT_DESCRIPTION = 1000;

/** Most calendars kept in one list. */
export const MAX_PROJECTED_CALENDARS = 25;

/** Most attendee names kept for one event. */
export const MAX_PROJECTED_ATTENDEES = 10;

/** Longest person name kept. */
const MAX_PROJECTED_NAME = 80;

/** Longest event or calendar identifier kept. */
const MAX_PROJECTED_ID = 300;

/** Longest plain date or time zone string kept. */
const MAX_PROJECTED_TIME = 60;

/** Keys that may wrap the real Calendar payload. */
const CALENDAR_WRAPPERS = [
  "event_data",
  "response_data",
  "result",
  "data",
  "payload",
  "response"
];

/** E-mail addresses never belong in a calendar title, place or description. */
const EMAIL_ADDRESS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

/**
 * Clean one calendar text field.
 *
 * HTML, entities and e-mail addresses are removed and whitespace is collapsed.
 * A title, place or description can hold an address by accident; the address
 * is never needed to answer a question about an event.
 */
function calendarText(value: unknown): string {
  return plainText(value)
    .replace(EMAIL_ADDRESS, " ")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/[\s,;:]+$/, "")
    .trim();
}

/** Plain calendar text, cleaned and cut to one limit. */
function calendarClip(value: unknown, limit: number): string {
  return clipText(calendarText(value), limit);
}

/** A person's display name only. E-mail addresses stay on the server. */
function personName(value: unknown): string {
  const record = asRecord(value);
  if (!record) return "";
  const name = calendarText(pick(record, ["displayName", "name"]));
  if (!name) return "";
  return clipText(name, MAX_PROJECTED_NAME);
}

/** Unique attendee names, capped. Addresses and response status are dropped. */
function attendeeNames(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const names: string[] = [];
  for (const entry of list) {
    const name = personName(entry);
    if (name && !names.includes(name)) names.push(name);
    if (names.length >= MAX_PROJECTED_ATTENDEES) break;
  }
  return names;
}

/**
 * Read one event time.
 *
 * An all-day event carries a plain date such as "2026-12-27"; it is kept as
 * that date. A timed event carries a timestamp and becomes a short ISO string.
 */
function eventTime(value: unknown): { text: string; allDay: boolean } {
  if (typeof value === "string") {
    const raw = value.trim();
    if (!raw) return { text: "", allDay: false };
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      return { text: clipText(raw, MAX_PROJECTED_TIME), allDay: true };
    }
    return { text: shortDate(raw), allDay: false };
  }
  const record = asRecord(value);
  if (!record) return { text: "", allDay: false };
  const dateTime = asText(pick(record, ["dateTime", "date_time"])).trim();
  if (dateTime) return { text: shortDate(dateTime), allDay: false };
  const date = asText(pick(record, ["date"])).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { text: date, allDay: true };
  }
  if (date) return { text: clipText(date, MAX_PROJECTED_TIME), allDay: false };
  return { text: "", allDay: false };
}

/** True when a record looks like one Calendar event. */
function looksLikeEvent(record: UnknownRecord): boolean {
  return (
    Object.hasOwn(record, "start") ||
    Object.hasOwn(record, "end") ||
    (Object.hasOwn(record, "summary") && Object.hasOwn(record, "id"))
  );
}

/**
 * Find the first list of records under one of these keys, through wrappers.
 *
 * Composio tools wrap Google's response in different shapes (`items`,
 * `events`, `event_data.event_data`, `data`, `response_data`). Only real
 * record entries are kept. An empty list stays empty.
 */
function calendarRows(data: unknown, keys: string[]): unknown[] {
  let level: unknown[] = [data];
  for (let depth = 0; depth < 5 && level.length > 0; depth++) {
    const next: unknown[] = [];
    for (const node of level) {
      if (Array.isArray(node)) {
        const rows = objectRows(node);
        if (rows.length > 0) return rows;
        continue;
      }
      const record = asRecord(node);
      if (!record) continue;
      for (const key of keys) {
        const value = record[key];
        if (Array.isArray(value)) return objectRows(value);
      }
      for (const key of CALENDAR_WRAPPERS) {
        const value = record[key];
        if (value !== undefined && value !== null) next.push(value);
      }
    }
    level = next;
  }
  return [];
}

/** Find the one event record in a single-event result, or null. */
function singleEvent(data: unknown): UnknownRecord | null {
  let level: unknown[] = [data];
  for (let depth = 0; depth < 5 && level.length > 0; depth++) {
    const next: unknown[] = [];
    for (const node of level) {
      if (Array.isArray(node)) {
        const rows = objectRows(node);
        if (rows.length > 0) return asRecord(rows[0]);
        continue;
      }
      const record = asRecord(node);
      if (!record) continue;
      if (Object.hasOwn(record, "event")) {
        const event = asRecord(record.event);
        if (event) return event;
      }
      if (looksLikeEvent(record)) return record;
      for (const key of CALENDAR_WRAPPERS) {
        const value = record[key];
        if (value !== undefined && value !== null) next.push(value);
      }
    }
    level = next;
  }
  return null;
}

/** Find the one account record in a profile result, or null. */
function calendarProfile(data: unknown): UnknownRecord | null {
  let level: unknown[] = [data];
  for (let depth = 0; depth < 5 && level.length > 0; depth++) {
    const next: unknown[] = [];
    for (const node of level) {
      const record = asRecord(node);
      if (!record) continue;
      const nested = asRecord(record.user) ?? asRecord(record.profile);
      const holder = nested ?? record;
      if (
        pick(holder, ["displayName", "display_name", "timeZone", "time_zone"])
      ) {
        return holder;
      }
      for (const key of CALENDAR_WRAPPERS) {
        const value = record[key];
        if (value !== undefined && value !== null) next.push(value);
      }
    }
    level = next;
  }
  return null;
}

/**
 * One event: useful details only.
 *
 * The event ID is kept so a later read can ask for this exact event, like a
 * message ID in Gmail. Recurrence rules, recurringEventId, etags, iCalUID,
 * htmlLink, hangoutLink, conference data, reminders, attachments, color IDs,
 * visibility, creator and attendee addresses never pass. Attendees become a
 * count plus display names (never addresses or response status).
 */
function eventSummary(row: unknown, withDescription: boolean): UnknownRecord {
  const record = asRecord(row) ?? {};
  const start = eventTime(pick(record, ["start"]));
  const end = eventTime(pick(record, ["end"]));
  const attendees = Array.isArray(record.attendees) ? record.attendees : [];
  const summary: UnknownRecord = {
    eventId: clipText(
      plainText(pick(record, ["id", "eventId", "event_id"])).trim(),
      MAX_PROJECTED_ID
    ),
    title: calendarClip(
      pick(record, ["summary", "title"]),
      MAX_PROJECTED_EVENT_TITLE
    ),
    start: start.text,
    end: end.text,
    allDay: start.allDay,
    location: calendarClip(
      pick(record, ["location"]),
      MAX_PROJECTED_EVENT_LOCATION
    ),
    organizer: personName(pick(record, ["organizer", "creator"])),
    attendees: attendeeNames(attendees),
    attendeeCount: attendees.length
  };
  if (withDescription) {
    summary.description = calendarClip(
      pick(record, ["description"]),
      MAX_PROJECTED_EVENT_DESCRIPTION
    );
  }
  return summary;
}

/** One calendar entry: target ID, display name, primary flag and time zone. */
function calendarSummary(row: unknown): UnknownRecord {
  const record = asRecord(row) ?? {};
  return {
    calendarId: clipText(
      plainText(pick(record, ["calendarId", "calendar_id", "id"])).trim(),
      MAX_PROJECTED_ID
    ),
    name: calendarClip(
      pick(record, ["summaryOverride", "summary", "name", "title"]),
      MAX_PROJECTED_EVENT_TITLE
    ),
    primary: pick(record, ["primary"]) === true,
    timeZone: calendarClip(
      pick(record, ["timeZone", "time_zone"]),
      MAX_PROJECTED_TIME
    )
  };
}

/**
 * Project one Google Calendar result (Stage 3E).
 *
 * The four approved read actions have explicit shapes. An action this
 * projector does not know becomes a short note, never raw provider data, so a
 * future read action cannot leak by accident. The function never throws.
 */
export function projectGoogleCalendarResult(
  toolSlug: string,
  data: unknown
): unknown {
  try {
    if (toolSlug === "GOOGLECALENDAR_EVENTS_LIST") {
      const rows = calendarRows(data, [
        "items",
        "events",
        "event_data",
        "eventData"
      ]);
      const kept = rows.slice(0, MAX_PROJECTED_EVENTS);
      return {
        events: kept.map((row) => eventSummary(row, false)),
        count: kept.length,
        hasMore: rows.length > kept.length
      };
    }

    if (toolSlug === "GOOGLECALENDAR_EVENTS_GET") {
      const row = singleEvent(data);
      if (!row) return { event: null };
      return { event: eventSummary(row, true) };
    }

    if (toolSlug === "GOOGLECALENDAR_LIST_CALENDARS") {
      const rows = calendarRows(data, [
        "items",
        "calendars",
        "calendar_list",
        "calendarList",
        "calendar_list_entries"
      ]);
      const kept = rows.slice(0, MAX_PROJECTED_CALENDARS);
      return {
        calendars: kept.map(calendarSummary),
        count: kept.length,
        hasMore: rows.length > kept.length
      };
    }

    if (toolSlug === "GOOGLECALENDAR_GET_CURRENT_USER") {
      const record = calendarProfile(data);
      if (!record) return { displayName: "", timeZone: "" };
      return {
        displayName: calendarClip(
          pick(record, ["displayName", "display_name"]),
          MAX_PROJECTED_NAME
        ),
        timeZone: calendarClip(
          pick(record, ["timeZone", "time_zone"]),
          MAX_PROJECTED_TIME
        )
      };
    }

    return { note: "This result was not shown in a safe form." };
  } catch {
    return { note: "This result could not be read in a safe form." };
  }
}
