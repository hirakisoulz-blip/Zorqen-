// Stage 3E tests: Google Calendar as the second read-only app integration.
//
// The same generic core that runs Gmail runs Calendar. These tests show that
// only the four approved read actions can run, that write, edit and delete
// actions never reach the provider, and that the Calendar projector is the
// privacy boundary for everything Google returns.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { searchAppTools, DiscoveryRegistry } from "../src/discovery.ts";
import {
  ExecutionLimiter,
  MAX_RESULT_CHARACTERS,
  boundToolOutput,
  runAppTool
} from "../src/execution.ts";
import {
  actionTitle,
  answerFallback,
  cleanAnswer,
  hasInternalDetail,
  progressMessage
} from "../src/presentation.ts";
import {
  MAX_PROJECTED_ATTENDEES,
  MAX_PROJECTED_CALENDARS,
  MAX_PROJECTED_EVENT_DESCRIPTION,
  MAX_PROJECTED_EVENTS,
  MAX_PROJECTED_EVENT_LOCATION,
  MAX_PROJECTED_EVENT_TITLE,
  projectGoogleCalendarResult
} from "../src/result-projection.ts";
import {
  classifyTool,
  executableToolkits,
  executableToolSlugs,
  isExecutableTool,
  isReadActionAnywhere,
  isApprovalGatedTool,
  approvalRequiredToolSlugs,
  projectToolResult
} from "../src/tool-policy.ts";
import { executionSystemPrompt } from "../src/execution-tools.ts";
import { createFakeClient, type FakeSearchTool } from "./fake-composio.ts";

// ── Fixtures ──────────────────────────────────────────────────────────

const CAL_ACCOUNT = {
  id: "ca_calendar",
  userId: "zorqen_user_one",
  toolkit: "googlecalendar",
  status: "ACTIVE"
};

const EVENTS_LIST: FakeSearchTool = {
  slug: "GOOGLECALENDAR_EVENTS_LIST",
  toolkit: "googlecalendar",
  description: "List events in a calendar.",
  inputSchema: {
    type: "object",
    properties: {
      calendar_id: { type: "string" },
      time_min: { type: "string" }
    },
    additionalProperties: false
  }
};

const EVENTS_GET: FakeSearchTool = {
  slug: "GOOGLECALENDAR_EVENTS_GET",
  toolkit: "googlecalendar",
  description: "Read one calendar event by its ID.",
  inputSchema: {
    type: "object",
    properties: {
      event_id: { type: "string" },
      calendar_id: { type: "string" }
    },
    required: ["event_id"],
    additionalProperties: false
  }
};

const LIST_CALENDARS: FakeSearchTool = {
  slug: "GOOGLECALENDAR_LIST_CALENDARS",
  toolkit: "googlecalendar",
  description: "List Google calendars for the connected account.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false }
};

const CURRENT_USER: FakeSearchTool = {
  slug: "GOOGLECALENDAR_GET_CURRENT_USER",
  toolkit: "googlecalendar",
  description: "Read the connected calendar account profile.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false }
};

const ALL_CALENDAR_TOOLS = [
  EVENTS_LIST,
  EVENTS_GET,
  LIST_CALENDARS,
  CURRENT_USER
];

type FakeClient = ReturnType<typeof createFakeClient>["client"];

function discovered(
  slug: string,
  toolkit = "googlecalendar",
  inputSchema: Record<string, unknown> | null = {
    type: "object",
    properties: { calendar_id: { type: "string" } }
  }
) {
  return {
    slug,
    toolkit,
    description: "A tool for the tests.",
    ...(inputSchema ? { inputSchema } : {}),
    knownPitfalls: [],
    schemaAvailable: Boolean(inputSchema)
  };
}

async function asyncCodeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    return (error as { code?: string }).code ?? "no_code";
  }
  return "no_error";
}

function env(toolkits = "googlecalendar") {
  return { COMPOSIO_TOOLKITS: toolkits };
}

function depsFor(
  client: FakeClient,
  registry: DiscoveryRegistry,
  limiter = new ExecutionLimiter()
) {
  return {
    client,
    clerkUserId: "user_one",
    env: env("gmail,googlecalendar"),
    registry,
    limiter
  };
}

async function seedCalendar(
  client: FakeClient,
  registry: DiscoveryRegistry,
  query: string
): Promise<void> {
  await searchAppTools(client, "user_one", query, env(), registry);
}

/** A realistic Google Calendar event with plenty of fields to strip. */
function googleEvent(overrides: Record<string, unknown> = {}) {
  return {
    kind: "calendar#event",
    etag: '"etag-secret-123"',
    id: "evt_1",
    status: "confirmed",
    htmlLink: "https://www.google.com/calendar/event?eid=secret-link",
    created: "2026-12-20T10:00:00.000Z",
    updated: "2026-12-21T10:00:00.000Z",
    summary: "Design review <b>with Ana</b>",
    description:
      '<p>Bring the <a href="https://secret.example/x">draft</a>. Contact ana@example.com</p>',
    location: "Room 4, ana@example.com",
    creator: { email: "ana@example.com", displayName: "Ana Creator" },
    organizer: { email: "ana@example.com", displayName: "Ana Organizer" },
    start: { dateTime: "2026-12-28T10:00:00+01:00", timeZone: "Europe/Berlin" },
    end: { dateTime: "2026-12-28T11:00:00+01:00", timeZone: "Europe/Berlin" },
    attendees: [
      {
        email: "ana@example.com",
        displayName: "Ana",
        responseStatus: "accepted",
        organizer: true
      },
      { email: "bo@example.com", responseStatus: "needsAction" },
      { email: "cy@example.com", displayName: "Cy", responseStatus: "declined" }
    ],
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
    recurringEventId: "evt_series_1",
    iCalUID: "evt_1@google.com",
    hangoutLink: "https://meet.google.com/abc-defg-hij",
    conferenceData: {
      entryPoints: [{ uri: "https://meet.google.com/abc-defg-hij" }]
    },
    reminders: { useDefault: false, overrides: [{ method: "email" }] },
    colorId: "9",
    visibility: "private",
    transparency: "opaque",
    attachments: [
      { fileUrl: "https://drive.google.com/secret", title: "Plan" }
    ],
    extendedProperties: { private: { secret: "hidden-prop" } },
    ...overrides
  };
}

// ── Policy classification ─────────────────────────────────────────────

test("the Google Calendar profile approves four read actions and marks the rest", () => {
  assert.deepEqual(executableToolSlugs("googlecalendar").sort(), [
    "GOOGLECALENDAR_EVENTS_GET",
    "GOOGLECALENDAR_EVENTS_LIST",
    "GOOGLECALENDAR_GET_CURRENT_USER",
    "GOOGLECALENDAR_LIST_CALENDARS"
  ]);

  // Every approved action is read. Nothing else in the profile is.
  for (const slug of executableToolSlugs("googlecalendar")) {
    assert.equal(classifyTool("googlecalendar", slug), "read", slug);
  }

  // Write and edit actions are listed as write and cannot run.
  for (const slug of [
    "GOOGLECALENDAR_CREATE_EVENT",
    "GOOGLECALENDAR_UPDATE_EVENT",
    "GOOGLECALENDAR_PATCH_EVENT",
    "GOOGLECALENDAR_EVENTS_MOVE",
    "GOOGLECALENDAR_EVENTS_IMPORT",
    "GOOGLECALENDAR_QUICK_ADD",
    "GOOGLECALENDAR_CREATE_CALENDAR",
    "GOOGLECALENDAR_PATCH_CALENDAR",
    "GOOGLECALENDAR_CALENDAR_LIST_INSERT",
    "GOOGLECALENDAR_ACL_INSERT"
  ]) {
    assert.equal(classifyTool("googlecalendar", slug), "write", slug);
    assert.equal(isExecutableTool("googlecalendar", slug), false, slug);
  }

  // Delete, clear and remove actions are listed as destructive.
  for (const slug of [
    "GOOGLECALENDAR_DELETE_EVENT",
    "GOOGLECALENDAR_CLEAR_CALENDAR",
    "GOOGLECALENDAR_REMOVE_ATTENDEE",
    "GOOGLECALENDAR_CALENDARS_DELETE",
    "GOOGLECALENDAR_CALENDAR_LIST_DELETE",
    "GOOGLECALENDAR_ACL_DELETE",
    "GOOGLECALENDAR_CHANNELS_STOP"
  ]) {
    assert.equal(classifyTool("googlecalendar", slug), "destructive", slug);
    assert.equal(isExecutableTool("googlecalendar", slug), false, slug);
  }

  // Unapproved read-only Calendar actions stay unknown and refused.
  for (const slug of [
    "GOOGLECALENDAR_FIND_EVENT",
    "GOOGLECALENDAR_FREE_BUSY_QUERY",
    "GOOGLECALENDAR_FIND_FREE_SLOTS",
    "GOOGLECALENDAR_LIST_SETTINGS",
    "GOOGLECALENDAR_ACL_GET",
    "GOOGLECALENDAR_COLORS_GET",
    "GOOGLECALENDAR_GET_CURRENT_DATE_TIME",
    "GOOGLECALENDAR_NOT_A_TOOL"
  ]) {
    assert.equal(classifyTool("googlecalendar", slug), null, slug);
    assert.equal(isExecutableTool("googlecalendar", slug), false, slug);
  }
});

test("Calendar event creation requires exact user approval", () => {
  assert.deepEqual(approvalRequiredToolSlugs("googlecalendar"), [
    "GOOGLECALENDAR_CREATE_EVENT"
  ]);
  assert.equal(
    isApprovalGatedTool("googlecalendar", "GOOGLECALENDAR_CREATE_EVENT"),
    true
  );
  assert.equal(
    isApprovalGatedTool("googlecalendar", "GOOGLECALENDAR_UPDATE_EVENT"),
    false
  );
});

test("app profiles never lend each other's policy", () => {
  assert.equal(classifyTool("googlecalendar", "GMAIL_SEND_EMAIL"), null);
  assert.equal(classifyTool("googlecalendar", "GMAIL_FETCH_EMAILS"), null);
  assert.equal(classifyTool("gmail", "GOOGLECALENDAR_EVENTS_LIST"), null);
  assert.equal(classifyTool("gmail", "GOOGLECALENDAR_DELETE_EVENT"), null);
  assert.equal(classifyTool("slack", "GOOGLECALENDAR_EVENTS_LIST"), null);
  assert.deepEqual(executableToolkits(), ["gmail", "googlecalendar", "github"]);
});

test("only read actions are recovery candidates for Calendar too", () => {
  assert.equal(isReadActionAnywhere("GOOGLECALENDAR_EVENTS_LIST"), true);
  assert.equal(isReadActionAnywhere("GOOGLECALENDAR_LIST_CALENDARS"), true);
  assert.equal(isReadActionAnywhere("GOOGLECALENDAR_CREATE_EVENT"), false);
  assert.equal(isReadActionAnywhere("GOOGLECALENDAR_DELETE_EVENT"), false);
  assert.equal(isReadActionAnywhere("GOOGLECALENDAR_FIND_EVENT"), false);
});

// ── Write, edit and delete actions never reach the provider ──────────

test("Calendar write, edit and delete actions are refused before the provider", async () => {
  const forbidden = [
    ["GOOGLECALENDAR_CREATE_EVENT", "write"],
    ["GOOGLECALENDAR_UPDATE_EVENT", "write"],
    ["GOOGLECALENDAR_PATCH_EVENT", "write"],
    ["GOOGLECALENDAR_EVENTS_MOVE", "write"],
    ["GOOGLECALENDAR_EVENTS_IMPORT", "write"],
    ["GOOGLECALENDAR_DELETE_EVENT", "destructive"],
    ["GOOGLECALENDAR_CLEAR_CALENDAR", "destructive"],
    ["GOOGLECALENDAR_REMOVE_ATTENDEE", "destructive"],
    ["GOOGLECALENDAR_ACL_DELETE", "destructive"]
  ] as const;

  const { client, calls } = createFakeClient({
    searchTools: ALL_CALENDAR_TOOLS,
    accounts: [CAL_ACCOUNT]
  });
  const registry = new DiscoveryRegistry("user_one");
  await seedCalendar(client, registry, "list calendars");
  const searchesAfterSeed = calls.search.length;

  for (const [slug, kind] of forbidden) {
    registry.remember([discovered(slug)]);
    assert.equal(classifyTool("googlecalendar", slug), kind, slug);
    assert.equal(
      await asyncCodeOf(() =>
        runAppTool(depsFor(client, registry), slug, { calendar_id: "primary" })
      ),
      "not_allowed_action",
      slug
    );
  }
  // A refused write action costs no provider call and no recovery search.
  assert.equal(calls.execute.length, 0);
  assert.equal(calls.search.length, searchesAfterSeed);

  // The same holds when the action is not even in memory: a write slug never
  // triggers a recovery search.
  const fresh = new DiscoveryRegistry("user_one");
  assert.equal(
    await asyncCodeOf(() =>
      runAppTool(depsFor(client, fresh), "GOOGLECALENDAR_CREATE_EVENT", {
        calendar_id: "primary"
      })
    ),
    "not_allowed_action"
  );
  assert.equal(calls.search.length, searchesAfterSeed);
  assert.equal(calls.execute.length, 0);
});

// ── Generic execution with the real Calendar projector ───────────────

test("a Calendar list runs through the generic core and keeps only safe fields", async () => {
  const { client, calls } = createFakeClient({
    searchTools: ALL_CALENDAR_TOOLS,
    accounts: [CAL_ACCOUNT],
    executeResult: {
      data: {
        kind: "calendar#events",
        summary: "ana@example.com",
        timeZone: "Europe/Berlin",
        nextPageToken: "tok_secret",
        items: [googleEvent(), googleEvent({ id: "evt_2", summary: "Lunch" })]
      }
    }
  });
  const registry = new DiscoveryRegistry("user_one");
  await seedCalendar(client, registry, "list events");

  const result = await runAppTool(
    depsFor(client, registry),
    "GOOGLECALENDAR_EVENTS_LIST",
    { calendar_id: "primary" }
  );

  assert.equal(result.projected, true);
  assert.equal(result.toolkit, "googlecalendar");
  const data = result.data as {
    events: Array<Record<string, unknown>>;
    count: number;
    hasMore: boolean;
  };
  assert.equal(data.count, 2);
  assert.equal(data.hasMore, false);
  assert.equal(data.events.length, 2);

  const first = data.events[0]!;
  assert.deepEqual(Object.keys(first).sort(), [
    "allDay",
    "attendeeCount",
    "attendees",
    "end",
    "eventId",
    "location",
    "organizer",
    "start",
    "timeZone",
    "title"
  ]);
  assert.equal(first.eventId, "evt_1");
  assert.equal(first.title, "Design review with Ana");
  assert.equal(first.location, "Room 4");
  assert.equal(first.organizer, "Ana Organizer");
  assert.deepEqual(first.attendees, ["Ana", "Cy"]);
  assert.equal(first.attendeeCount, 3);
  // Berlin in December is UTC+01:00. 10:00 local stays 10:00 at +01:00.
  assert.equal(first.start, "2026-12-28T10:00:00+01:00");
  assert.equal(first.end, "2026-12-28T11:00:00+01:00");
  assert.equal(first.timeZone, "Europe/Berlin");
  assert.equal(first.allDay, false);

  // The session was narrowed to Calendar and to the four approved actions.
  const config = calls.create.at(-1)?.config as {
    toolkits?: string[];
    tools?: Record<string, unknown>;
  };
  assert.deepEqual(config.toolkits, ["googlecalendar"]);

  const text = JSON.stringify(result.data);
  for (const leaked of [
    "ana@example.com",
    "bo@example.com",
    "cy@example.com",
    "etag",
    "htmlLink",
    "google.com/calendar",
    "RRULE",
    "recurringEventId",
    "iCalUID",
    "meet.google.com",
    "conferenceData",
    "reminders",
    "colorId",
    "visibility",
    "attachments",
    "extendedProperties",
    "hidden-prop",
    "needsAction",
    "tok_secret",
    "Ana Creator",
    "<b>",
    "<a ",
    "secret.example"
  ]) {
    assert.equal(text.includes(leaked), false, leaked);
  }
});

test("one Calendar event read keeps a bounded plain-text description", async () => {
  const { client } = createFakeClient({
    searchTools: ALL_CALENDAR_TOOLS,
    accounts: [CAL_ACCOUNT],
    executeResult: {
      data: {
        event_data: {
          event_data: {
            event: googleEvent({
              description: `<p>Agenda: ${"x".repeat(4000)}</p><script>alert(1)</script>`
            })
          }
        }
      }
    }
  });
  const registry = new DiscoveryRegistry("user_one");
  await seedCalendar(client, registry, "read event");

  const result = await runAppTool(
    depsFor(client, registry),
    "GOOGLECALENDAR_EVENTS_GET",
    { event_id: "evt_1" }
  );

  const data = result.data as {
    event: Record<string, unknown>;
  };
  assert.ok(data.event, "the event must be read through the wrappers");
  const description = String(data.event.description);
  assert.equal(data.event.title, "Design review with Ana");
  assert.ok(
    description.length <= MAX_PROJECTED_EVENT_DESCRIPTION + 1,
    `description length ${description.length}`
  );
  assert.ok(description.startsWith("Agenda: "));
  assert.equal(description.includes("<p>"), false);
  assert.equal(description.includes("alert(1)"), false);
  const text = JSON.stringify(result.data);
  assert.equal(text.includes("etag"), false);
  assert.equal(text.includes("meet.google.com"), false);
  assert.equal(text.includes("RRULE"), false);
});

test("an all-day event keeps its plain date and a wrapped result still reads", async () => {
  const { client } = createFakeClient({
    searchTools: ALL_CALENDAR_TOOLS,
    accounts: [CAL_ACCOUNT],
    executeResult: {
      data: {
        data: {
          event: googleEvent({
            id: "evt_allday",
            summary: "New Year's Eve",
            start: { date: "2026-12-31" },
            end: { date: "2027-01-01" }
          })
        }
      }
    }
  });
  const registry = new DiscoveryRegistry("user_one");
  await seedCalendar(client, registry, "read event");

  const result = await runAppTool(
    depsFor(client, registry),
    "GOOGLECALENDAR_EVENTS_GET",
    { event_id: "evt_allday" }
  );

  const event = (result.data as { event: Record<string, unknown> }).event;
  assert.equal(event.allDay, true);
  assert.equal(event.start, "2026-12-31");
  assert.equal(event.end, "2027-01-01");
  assert.equal(event.timeZone, "");
  assert.equal(
    answerFallback(result.data),
    "I found the event “New Year's Eve”."
  );
});

// ── Event times keep their own offset and time zone ──────────────────

function eventTimes(input: Record<string, unknown>) {
  const projected = projectGoogleCalendarResult("GOOGLECALENDAR_EVENTS_GET", {
    event: { id: "evt_time", summary: "Time check", ...input }
  }) as { event: Record<string, unknown> };
  return {
    start: projected.event.start,
    end: projected.event.end,
    timeZone: projected.event.timeZone,
    allDay: projected.event.allDay
  };
}

test("the Berlin UTC+01 event keeps its local time, offset and zone", () => {
  const times = eventTimes({
    start: { dateTime: "2026-12-28T10:00:00+01:00", timeZone: "Europe/Berlin" },
    end: { dateTime: "2026-12-28T11:00:00+01:00", timeZone: "Europe/Berlin" }
  });
  assert.equal(times.start, "2026-12-28T10:00:00+01:00");
  assert.equal(times.end, "2026-12-28T11:00:00+01:00");
  assert.equal(times.timeZone, "Europe/Berlin");
  assert.equal(times.allDay, false);

  // Not turned into UTC: 10:00 Berlin is not reported as 09:00Z.
  const text = JSON.stringify(times);
  assert.equal(text.includes("09:00"), false);
  assert.equal(String(times.start).endsWith("Z"), false);
  assert.equal(String(times.end).endsWith("Z"), false);
});

test("a UTC timestamp with a named zone is shown in that zone with its offset", () => {
  // Winter in Berlin: UTC+01:00. 08:00Z is 09:00 local.
  const winter = eventTimes({
    start: { dateTime: "2026-12-28T08:00:00Z", timeZone: "Europe/Berlin" },
    end: { dateTime: "2026-12-28T09:00:00Z", timeZone: "Europe/Berlin" }
  });
  assert.equal(winter.start, "2026-12-28T09:00:00+01:00");
  assert.equal(winter.end, "2026-12-28T10:00:00+01:00");
  assert.equal(winter.timeZone, "Europe/Berlin");

  // Summer in Berlin: UTC+02:00. 08:00Z is 10:00 local.
  const summer = eventTimes({
    start: { dateTime: "2026-07-01T08:00:00Z", timeZone: "Europe/Berlin" },
    end: { dateTime: "2026-07-01T09:30:00Z", timeZone: "Europe/Berlin" }
  });
  assert.equal(summer.start, "2026-07-01T10:00:00+02:00");
  assert.equal(summer.end, "2026-07-01T11:30:00+02:00");

  // A zone with a half-hour offset.
  const india = eventTimes({
    start: { dateTime: "2026-12-28T04:30:00Z", timeZone: "Asia/Kolkata" },
    end: { dateTime: "2026-12-28T05:00:00Z", timeZone: "Asia/Kolkata" }
  });
  assert.equal(india.start, "2026-12-28T10:00:00+05:30");
  assert.equal(india.end, "2026-12-28T10:30:00+05:30");
  assert.equal(india.timeZone, "Asia/Kolkata");
});

test("negative offsets, milliseconds and plain UTC are kept as sent", () => {
  const newYork = eventTimes({
    start: {
      dateTime: "2026-12-28T10:00:00-05:00",
      timeZone: "America/New_York"
    },
    end: { dateTime: "2026-12-28T11:30:00-05:00", timeZone: "America/New_York" }
  });
  assert.equal(newYork.start, "2026-12-28T10:00:00-05:00");
  assert.equal(newYork.end, "2026-12-28T11:30:00-05:00");
  assert.equal(newYork.timeZone, "America/New_York");

  // An offset written without a colon is normalised, not converted.
  const compact = eventTimes({
    start: { dateTime: "2026-12-28T10:00:00+0100", timeZone: "Europe/Berlin" }
  });
  assert.equal(compact.start, "2026-12-28T10:00:00+01:00");

  // Milliseconds survive.
  const precise = eventTimes({
    start: {
      dateTime: "2026-12-28T10:00:00.250+01:00",
      timeZone: "Europe/Berlin"
    }
  });
  assert.equal(precise.start, "2026-12-28T10:00:00.250+01:00");

  // A UTC zone stays UTC.
  const utc = eventTimes({
    start: { dateTime: "2026-12-28T10:00:00Z", timeZone: "UTC" },
    end: { dateTime: "2026-12-28T11:00:00Z", timeZone: "Etc/UTC" }
  });
  assert.equal(utc.start, "2026-12-28T10:00:00Z");
  assert.equal(utc.end, "2026-12-28T11:00:00Z");
  assert.equal(utc.timeZone, "UTC");

  // No named zone: the Z instant is kept as is.
  const bare = eventTimes({ start: { dateTime: "2026-12-28T10:00:00Z" } });
  assert.equal(bare.start, "2026-12-28T10:00:00Z");
  assert.equal(bare.timeZone, "");
});

test("all-day dates are never shifted by a zone or an offset", () => {
  const withZone = (start: unknown, end: unknown) => eventTimes({ start, end });

  // A date with a named zone stays the same calendar date.
  const zoned = withZone(
    { date: "2026-12-31", timeZone: "Pacific/Kiritimati" },
    { date: "2027-01-01", timeZone: "Pacific/Kiritimati" }
  );
  assert.equal(zoned.start, "2026-12-31");
  assert.equal(zoned.end, "2027-01-01");
  assert.equal(zoned.allDay, true);
  assert.equal(zoned.timeZone, "");

  // A plain date string in a string field stays a plain date.
  const stringDate = withZone("2026-12-31", "2027-01-01");
  assert.equal(stringDate.start, "2026-12-31");
  assert.equal(stringDate.end, "2027-01-01");
  assert.equal(stringDate.allDay, true);
  assert.equal(stringDate.timeZone, "");

  // A late-evening all-day date in a far-ahead zone is not moved back a day.
  const tokyo = withZone(
    { date: "2026-02-28", timeZone: "Asia/Tokyo" },
    { date: "2026-03-01", timeZone: "Asia/Tokyo" }
  );
  assert.equal(tokyo.start, "2026-02-28");
  assert.equal(tokyo.end, "2026-03-01");
  assert.equal(tokyo.allDay, true);
  assert.equal(tokyo.timeZone, "");
});

test("a hostile or unknown time zone is dropped and never leaks", () => {
  // A zone name that is not a plain IANA name is removed. The timestamp
  // keeps its own offset, and the instant is not converted.
  for (const zone of [
    "Europe/Berlin<script>alert(1)</script>",
    "ana@example.com",
    "Europe/Berlin; drop table",
    "x".repeat(200),
    { secret: "nested" },
    ["Europe/Berlin"]
  ]) {
    const times = eventTimes({
      start: { dateTime: "2026-12-28T10:00:00+01:00", timeZone: zone }
    });
    assert.equal(times.start, "2026-12-28T10:00:00+01:00");
    assert.equal(times.timeZone, "", `zone ${JSON.stringify(zone)}`);
    const text = JSON.stringify(times);
    for (const leaked of ["script", "example.com", "drop table", "secret"]) {
      assert.equal(text.includes(leaked), false, `${leaked} in ${text}`);
    }
  }

  // An unknown IANA name cannot be resolved, so the UTC instant is kept
  // instead of guessing an offset.
  const unknown = eventTimes({
    start: { dateTime: "2026-12-28T08:00:00Z", timeZone: "Mars/Olympus" }
  });
  assert.equal(unknown.start, "2026-12-28T08:00:00Z");
  assert.equal(unknown.timeZone, "Mars/Olympus");

  // When the start has no zone, a safe zone on the end is still reported.
  const endZone = eventTimes({
    start: { dateTime: "2026-12-28T10:00:00+01:00" },
    end: { dateTime: "2026-12-28T11:00:00+01:00", timeZone: "Europe/Berlin" }
  });
  assert.equal(endZone.timeZone, "Europe/Berlin");
});

test("malformed clock values never throw and garbage is not converted", () => {
  // 31 February is not a date: it is not treated as a real timestamp.
  const impossible = eventTimes({
    start: { dateTime: "2026-02-31T10:00:00+01:00", timeZone: "Europe/Berlin" }
  });
  assert.equal(impossible.allDay, false);

  // Not a timestamp at all: kept as short plain text, as before.
  const junk = eventTimes({ start: { dateTime: "not a real date" } });
  assert.equal(junk.start, "not a real date");

  // A clock with impossible minutes is not accepted as an offset time.
  const badClock = eventTimes({
    start: { dateTime: "2026-12-28T10:99:00+01:00", timeZone: "Europe/Berlin" }
  });
  assert.equal(badClock.allDay, false);
  for (const value of [impossible.start, badClock.start]) {
    assert.equal(typeof value, "string");
    assert.ok(String(value).length <= 60, `too long: ${value}`);
  }

  // String start/end values keep their own offset too.
  const strings = eventTimes({
    start: "2026-12-28T10:00:00+01:00",
    end: "2026-12-28T11:00:00+01:00"
  });
  assert.equal(strings.start, "2026-12-28T10:00:00+01:00");
  assert.equal(strings.end, "2026-12-28T11:00:00+01:00");
  assert.equal(strings.allDay, false);
  assert.equal(strings.timeZone, "");
});

test("a Calendar list action keeps only calendar names, IDs and time zones", async () => {
  const { client } = createFakeClient({
    searchTools: ALL_CALENDAR_TOOLS,
    accounts: [CAL_ACCOUNT],
    executeResult: {
      data: {
        items: [
          {
            kind: "calendar#calendarListEntry",
            etag: '"cal-etag"',
            id: "ana@example.com",
            summary: "Ana",
            description: "private calendar description",
            timeZone: "Europe/Berlin",
            colorId: "1",
            backgroundColor: "#ffffff",
            accessRole: "owner",
            primary: true,
            selected: true,
            defaultReminders: [{ method: "popup", minutes: 10 }],
            notificationSettings: {
              notifications: [{ type: "eventCreation", method: "email" }]
            },
            conferenceProperties: {
              allowedConferenceSolutionTypes: ["hangoutsMeet"]
            }
          },
          {
            id: "team@group.calendar.google.com",
            summaryOverride: "Team <i>Calendar</i>",
            timeZone: "UTC",
            accessRole: "reader"
          }
        ]
      }
    }
  });
  const registry = new DiscoveryRegistry("user_one");
  await seedCalendar(client, registry, "list calendars");

  const result = await runAppTool(
    depsFor(client, registry),
    "GOOGLECALENDAR_LIST_CALENDARS",
    {}
  );

  const data = result.data as {
    calendars: Array<Record<string, unknown>>;
    count: number;
  };
  assert.equal(data.count, 2);
  assert.deepEqual(Object.keys(data.calendars[0]!).sort(), [
    "calendarId",
    "name",
    "primary",
    "timeZone"
  ]);
  assert.equal(data.calendars[0]!.calendarId, "ana@example.com");
  assert.equal(data.calendars[0]!.name, "Ana");
  assert.equal(data.calendars[0]!.primary, true);
  assert.equal(data.calendars[0]!.timeZone, "Europe/Berlin");
  assert.equal(data.calendars[1]!.name, "Team Calendar");
  assert.equal(data.calendars[1]!.primary, false);
  assert.equal(data.calendars[1]!.calendarId, "team@group.calendar.google.com");

  const text = JSON.stringify(result.data);
  for (const leaked of [
    "accessRole",
    "colorId",
    "backgroundColor",
    "defaultReminders",
    "notificationSettings",
    "conferenceProperties",
    "private calendar description",
    "cal-etag",
    "reader",
    "owner"
  ]) {
    assert.equal(text.includes(leaked), false, leaked);
  }
});

test("the Calendar profile keeps a display name and time zone only", async () => {
  const { client } = createFakeClient({
    searchTools: ALL_CALENDAR_TOOLS,
    accounts: [CAL_ACCOUNT],
    executeResult: {
      data: {
        data: {
          displayName: "Ana <b>R</b>",
          email: "ana@example.com",
          id: "account_secret_12345",
          timeZone: "Europe/Berlin",
          primaryCalendarId: "ana@example.com"
        }
      }
    }
  });
  const registry = new DiscoveryRegistry("user_one");
  await seedCalendar(client, registry, "calendar account");

  const result = await runAppTool(
    depsFor(client, registry),
    "GOOGLECALENDAR_GET_CURRENT_USER",
    {}
  );

  assert.deepEqual(result.data, {
    displayName: "Ana R",
    timeZone: "Europe/Berlin"
  });
  const text = JSON.stringify(result.data);
  assert.equal(text.includes("ana@example.com"), false);
  assert.equal(text.includes("account_secret_12345"), false);
});

// ── HTML, malformed input and privacy filtering ──────────────────────

test("HTML, entities and e-mail addresses are removed from calendar text", () => {
  const projected = projectGoogleCalendarResult("GOOGLECALENDAR_EVENTS_LIST", {
    items: [
      {
        id: "evt_html",
        summary: "<script>alert(1)</script>Standup &amp; sync",
        start: { dateTime: "2026-12-28T10:00:00Z" },
        location: "Room 4 &middot; contact ana@example.com",
        organizer: { email: "only@example.com" },
        attendees: [
          { email: "only@example.com" },
          { email: "ana@example.com", displayName: "Ana &lt;PM&gt;" }
        ]
      }
    ]
  }) as { events: Array<Record<string, unknown>> };

  const event = projected.events[0]!;
  assert.equal(event.title, "Standup & sync");
  assert.equal(event.location, "Room 4 &middot; contact");
  assert.equal(event.organizer, "");
  assert.deepEqual(event.attendees, ["Ana <PM>"]);
  assert.equal(event.attendeeCount, 2);
  const text = JSON.stringify(projected);
  assert.equal(text.includes("example.com"), false);
  assert.equal(text.includes("alert"), false);
});

test("malformed and non-object calendar results never throw or leak", () => {
  for (const raw of [
    "not an object",
    42,
    null,
    undefined,
    { items: "nope" },
    {
      items: [
        null,
        "text",
        7,
        { summary: "Only this", start: { dateTime: "2026-12-28T10:00:00Z" } }
      ]
    },
    { items: [{ id: "e1", start: { dateTime: "not a real date" }, end: null }] }
  ]) {
    const listed = projectGoogleCalendarResult(
      "GOOGLECALENDAR_EVENTS_LIST",
      raw
    ) as { events: Array<Record<string, unknown>>; count: number };
    assert.ok(Array.isArray(listed.events));
    assert.equal(listed.count, listed.events.length);

    const single = projectGoogleCalendarResult(
      "GOOGLECALENDAR_EVENTS_GET",
      raw
    ) as { event: unknown };
    assert.ok(single.event === null || typeof single.event === "object");

    const calendars = projectGoogleCalendarResult(
      "GOOGLECALENDAR_LIST_CALENDARS",
      raw
    ) as { calendars: unknown[] };
    assert.ok(Array.isArray(calendars.calendars));

    const profile = projectGoogleCalendarResult(
      "GOOGLECALENDAR_GET_CURRENT_USER",
      raw
    ) as Record<string, unknown>;
    assert.equal(typeof profile.displayName, "string");
    assert.equal(typeof profile.timeZone, "string");
  }

  // The one readable record survives and the junk entries are skipped.
  const kept = projectGoogleCalendarResult("GOOGLECALENDAR_EVENTS_LIST", {
    items: [null, "text", 7, { summary: "Only this", id: "e1" }]
  }) as { events: Array<{ title: string }>; count: number };
  assert.equal(kept.count, 1);
  assert.equal(kept.events[0]!.title, "Only this");
});

test("calendar plain text keeps comparison symbols and drops HTML tags", () => {
  const projected = projectGoogleCalendarResult("GOOGLECALENDAR_EVENTS_GET", {
    event: {
      id: "evt_plain",
      summary: "Budget talk: price < 100 and > 50",
      description: "Total < 100 and > 50",
      start: { date: "2026-12-28" }
    }
  }) as { event: Record<string, unknown> };
  assert.equal(projected.event.title, "Budget talk: price < 100 and > 50");
  assert.equal(projected.event.description, "Total < 100 and > 50");
});

test("an unhandled Calendar action is never returned raw", () => {
  const raw = { headers: { secret: "provider-only" }, items: [{ id: "x" }] };
  const projected = projectGoogleCalendarResult(
    "GOOGLECALENDAR_FREE_BUSY_QUERY",
    raw
  );
  const text = JSON.stringify(projected);
  assert.equal(text.includes("provider-only"), false);
  assert.equal(text.includes("headers"), false);
  assert.ok(text.includes("not shown in a safe form"));
});

test("every executable Calendar read action has an explicit projection", () => {
  const raw = {
    secret: "provider-only",
    items: [{ id: "x", summary: "Event", secret: "provider-only" }]
  };
  for (const slug of executableToolSlugs("googlecalendar")) {
    const projected = projectToolResult("googlecalendar", slug, raw);
    assert.equal(projected.projected, true, slug);
    const text = JSON.stringify(projected.data);
    assert.equal(text.includes("provider-only"), false, slug);
  }
});

// ── Bounds, trimming and empty results ───────────────────────────────

test("Calendar lists of 1, 2, 3 and 10 events stay useful", () => {
  for (const count of [1, 2, 3, 10]) {
    const projected = projectGoogleCalendarResult(
      "GOOGLECALENDAR_EVENTS_LIST",
      {
        items: Array.from({ length: count }, (_, index) =>
          googleEvent({ id: `evt_${index}`, summary: `Event ${index}` })
        )
      }
    ) as {
      events: Array<{ title: string; start: string }>;
      count: number;
      hasMore: boolean;
    };
    assert.equal(projected.events.length, count, `kept ${count}`);
    assert.equal(projected.count, count, `count ${count}`);
    assert.equal(projected.hasMore, false, `hasMore ${count}`);
    assert.equal(
      projected.events.every((event) => event.title && event.start),
      true,
      `useful ${count}`
    );
    const bounded = boundToolOutput(projected);
    assert.ok(
      JSON.stringify(bounded.data).length <= MAX_RESULT_CHARACTERS,
      `size ${count}`
    );
  }
});

test("more than ten events are cut and marked hasMore", () => {
  const projected = projectGoogleCalendarResult("GOOGLECALENDAR_EVENTS_LIST", {
    items: Array.from({ length: 14 }, (_, index) =>
      googleEvent({ id: `evt_${index}`, summary: `Event ${index}` })
    )
  }) as {
    events: Array<{ title: string }>;
    count: number;
    hasMore: boolean;
  };
  assert.equal(projected.events.length, MAX_PROJECTED_EVENTS);
  assert.equal(projected.count, MAX_PROJECTED_EVENTS);
  assert.equal(projected.hasMore, true);
  assert.equal(projected.events[0]!.title, "Event 0");
});

test("oversized calendar fields are clipped to their limits", () => {
  const projected = projectGoogleCalendarResult("GOOGLECALENDAR_EVENTS_GET", {
    event: googleEvent({
      summary: "T".repeat(500),
      location: "L".repeat(500),
      description: "D ".repeat(3000),
      attendees: Array.from({ length: 40 }, (_, index) => ({
        displayName: `Person ${index}`,
        email: `person${index}@example.com`
      }))
    })
  }) as { event: Record<string, unknown> };

  assert.ok(
    String(projected.event.title).length <= MAX_PROJECTED_EVENT_TITLE + 1
  );
  assert.ok(
    String(projected.event.location).length <= MAX_PROJECTED_EVENT_LOCATION + 1
  );
  assert.ok(
    String(projected.event.description).length <=
      MAX_PROJECTED_EVENT_DESCRIPTION + 1
  );
  assert.equal(
    (projected.event.attendees as string[]).length,
    MAX_PROJECTED_ATTENDEES
  );
  assert.equal(projected.event.attendeeCount, 40);

  const calendars = projectGoogleCalendarResult(
    "GOOGLECALENDAR_LIST_CALENDARS",
    {
      items: Array.from({ length: 40 }, (_, index) => ({
        id: `cal_${index}`,
        summary: `Calendar ${index}`
      }))
    }
  ) as { calendars: unknown[]; count: number; hasMore: boolean };
  assert.equal(calendars.calendars.length, MAX_PROJECTED_CALENDARS);
  assert.equal(calendars.hasMore, true);
});

test("a big Calendar result is trimmed item by item, not dropped", () => {
  const data = {
    events: Array.from({ length: 10 }, (_, index) => ({
      title: `Event ${index}`,
      description: "y".repeat(4000),
      extra: Array.from({ length: 50 }, () => "z".repeat(200))
    }))
  };
  const bounded = boundToolOutput(data);
  const output = bounded.data as { events?: Array<{ title: string }> };
  assert.equal(bounded.truncated, true);
  assert.ok(Array.isArray(output.events), "events were dropped");
  assert.ok(output.events!.length >= 1);
  assert.equal(output.events![0]!.title, "Event 0");
  assert.ok(JSON.stringify(bounded.data).length <= MAX_RESULT_CHARACTERS);
});

test("empty Calendar results stay honest", () => {
  const noEvents = projectGoogleCalendarResult("GOOGLECALENDAR_EVENTS_LIST", {
    items: []
  });
  assert.deepEqual(noEvents, { events: [], count: 0, hasMore: false });
  assert.equal(
    answerFallback(noEvents),
    "I couldn't find any events that match."
  );

  const wrappedEmpty = projectGoogleCalendarResult(
    "GOOGLECALENDAR_EVENTS_LIST",
    { data: { event_data: { event_data: [] } } }
  );
  assert.deepEqual(wrappedEmpty, { events: [], count: 0, hasMore: false });

  const one = answerFallback({ events: [{ title: "One" }], count: 1 });
  assert.equal(one, "I found one matching event.");
  const three = answerFallback({ events: [{}, {}, {}], count: 3 });
  assert.equal(three, "I found 3 matching events.");

  const noEvent = projectGoogleCalendarResult("GOOGLECALENDAR_EVENTS_GET", {
    event: null
  });
  assert.deepEqual(noEvent, { event: null });
  assert.equal(answerFallback(noEvent), "I couldn't find that event.");

  const noCalendars = projectGoogleCalendarResult(
    "GOOGLECALENDAR_LIST_CALENDARS",
    { items: [] }
  );
  assert.deepEqual(noCalendars, { calendars: [], count: 0, hasMore: false });
  assert.equal(answerFallback(noCalendars), "I couldn't find any calendars.");
  assert.equal(
    answerFallback({ calendars: [{ name: "A" }], count: 1 }),
    "I found one calendar."
  );
  assert.equal(
    answerFallback({ calendars: [{ name: "A" }, { name: "B" }], count: 2 }),
    "I found 2 calendars."
  );
  assert.equal(
    answerFallback({ displayName: "", timeZone: "" }),
    "I checked your calendar account."
  );
});

// ── Friendly, non-technical wording ──────────────────────────────────

test("Calendar progress lines are friendly and never name a tool", () => {
  assert.equal(
    progressMessage("runAppTool", "GOOGLECALENDAR_EVENTS_LIST", "running"),
    "Checking your calendar…"
  );
  assert.equal(
    progressMessage("runAppTool", "GOOGLECALENDAR_EVENTS_LIST", "done"),
    "Checked your calendar"
  );
  assert.equal(
    progressMessage("runAppTool", "GOOGLECALENDAR_EVENTS_LIST", "failed"),
    "Could not check your calendar"
  );
  assert.equal(
    progressMessage("runAppTool", "GOOGLECALENDAR_EVENTS_GET", "running"),
    "Opening that event…"
  );
  assert.equal(
    progressMessage("runAppTool", "GOOGLECALENDAR_EVENTS_GET", "failed"),
    "Could not open that event"
  );
  assert.equal(
    progressMessage("runAppTool", "GOOGLECALENDAR_LIST_CALENDARS", "running"),
    "Looking at your calendars…"
  );
  assert.equal(
    progressMessage("runAppTool", "GOOGLECALENDAR_GET_CURRENT_USER", "running"),
    "Checking your account…"
  );
  for (const phase of ["running", "done", "failed"] as const) {
    const line = progressMessage(
      "runAppTool",
      "GOOGLECALENDAR_EVENTS_LIST",
      phase
    );
    assert.equal(/GOOGLECALENDAR|runAppTool|tool/i.test(line), false, line);
  }
  // Gmail wording is unchanged.
  assert.equal(
    progressMessage("runAppTool", "GMAIL_FETCH_EMAILS", "running"),
    "Checking your inbox…"
  );
  assert.equal(
    progressMessage(
      "runAppTool",
      "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
      "running"
    ),
    "Opening your email…"
  );
  // A Calendar action without its own line gets the generic app wording.
  assert.equal(
    progressMessage("runAppTool", "GOOGLECALENDAR_SOMETHING_NEW", "running"),
    "Working in Google Calendar…"
  );
});

test("Calendar answers hide tool names, slugs and raw payloads", () => {
  const leaked = [
    "I called runAppTool with GOOGLECALENDAR_EVENTS_LIST and GOOGLECALENDAR_EVENTS_GET.",
    "The slug was GOOGLECALENDAR_LIST_CALENDARS and it returned eventId and calendarId.",
    '{"toolSlug":"GOOGLECALENDAR_EVENTS_LIST","toolkit":"googlecalendar","arguments":{"calendar_id":"primary"}}'
  ];
  for (const text of leaked) {
    const answer = cleanAnswer(text);
    assert.equal(answer.includes("GOOGLECALENDAR"), false, answer);
    assert.equal(answer.includes("runAppTool"), false, answer);
    assert.equal(answer.includes("toolSlug"), false, answer);
    assert.equal(hasInternalDetail(answer), false, answer);
  }
  const sentence = cleanAnswer(
    "I used GOOGLECALENDAR_EVENTS_LIST to check your calendar."
  );
  assert.equal(sentence, "I used that action to check your calendar.");
  assert.equal(cleanAnswer("Nothing changed."), "Nothing changed.");
});

test("an action title for a Calendar action reads as plain words", () => {
  assert.equal(
    actionTitle("runAppTool", "GOOGLECALENDAR_EVENTS_LIST"),
    "Read information in Google Calendar"
  );
  assert.equal(
    actionTitle("runAppTool", "GOOGLECALENDAR_CREATE_EVENT"),
    "Change something in Google Calendar"
  );
});

test("the Calendar prompt uses the generic allowlisted-toolkit policy", () => {
  const alone = executionSystemPrompt({ COMPOSIO_TOOLKITS: "googlecalendar" });
  assert.ok(alone.includes("googlecalendar"));
  assert.ok(alone.includes("Read actions that may run directly:"));
  assert.ok(alone.includes("Approved write actions requiring approval:"));
  assert.equal(alone.includes("GOOGLECALENDAR_LIST_CALENDARS"), true);
  assert.equal(alone.includes("GMAIL_FETCH_EMAILS"), false);

  const gmailOnly = executionSystemPrompt({ COMPOSIO_TOOLKITS: "gmail" });
  assert.equal(gmailOnly.includes("googlecalendar"), false);
  const combined = executionSystemPrompt({
    COMPOSIO_TOOLKITS: "gmail,googlecalendar"
  });
  assert.ok(combined.includes("- gmail:"));
  assert.ok(combined.includes("- googlecalendar:"));
});

// ── Source-level guarantees ──────────────────────────────────────────

test("the execution core did not gain Calendar-specific code", () => {
  for (const file of ["../src/execution.ts", "../src/execution-tools.ts"]) {
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.equal(
      /GOOGLECALENDAR|googlecalendar/i.test(
        text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")
      ),
      false,
      file
    );
  }
});
