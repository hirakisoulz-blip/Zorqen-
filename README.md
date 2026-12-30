# Zorqen

An AI chat agent built on Cloudflare, powered by the [Agents SDK](https://developers.cloudflare.com/agents/).

Uses Workers AI (no API key required), with tools for weather, timezone detection, calculations with approval, task scheduling, and vision (image input).

## Quick start

```bash
git clone https://github.com/hirakisoulz-blip/Zorqen-.git
cd Zorqen-
npm install
npm run dev
```

> **Cloudflare authentication is required to run locally.** This template uses
> Workers AI with `"ai": { "remote": true }` in `wrangler.jsonc`, and Workers AI
> has no local simulator — so `npm run dev` opens a remote proxy session against
> Cloudflare and needs you to be authenticated. Either run `wrangler login` once
> in an interactive terminal, or set a `CLOUDFLARE_API_TOKEN` environment
> variable (e.g. in a `.env` file). No third-party (OpenAI/Anthropic) key is
> needed, but a Cloudflare login is.

> **Clerk keys are required.** The app now asks users to sign in. Follow
> [Authentication setup](#authentication-setup) before `npm run dev`, or the page
> shows a short setup message instead of the chat.

Open [http://localhost:5173](http://localhost:5173) to see your agent in action.

Try these prompts to see the different features:

- **"What's the weather in Paris?"** — server-side tool (runs automatically)
- **"What timezone am I in?"** — client-side tool (browser provides the answer)
- **"Calculate 5000 \* 3"** — approval tool (asks you before running)
- **"Remind me in 5 minutes to take a break"** — scheduling
- **Drop an image and ask "What's in this image?"** — vision (image understanding)

## Project structure

```
src/
  server.ts         # Worker: auth routes, agent routing, chat tools, scheduling
  auth.ts           # Server-only Clerk verification and signed chat cookie
  app.tsx           # Chat UI built with Kumo components
  client.tsx        # React entry point with ClerkProvider
  worker-env.d.ts   # Extra Worker secret types
  styles.css        # Tailwind + Kumo styles
```

## Authentication setup

Zorqen uses [Clerk](https://clerk.com) for sign-in and sign-up. Each signed-in
user gets a separate `ChatAgent` instance (one Durable Object per Clerk user ID).

### 1. Create a Clerk application

1. Open the [Clerk Dashboard](https://dashboard.clerk.com/) and create an
   application.
2. Use the **Development** instance while you test. It gives development keys.
3. Open **API keys** and copy the **Publishable Key** and the **Secret Key**.

### 2. Put the keys in the right place

| Variable                              | Where it goes                                                     | Who can see it       |
| ------------------------------------- | ----------------------------------------------------------------- | -------------------- |
| `VITE_CLERK_PUBLISHABLE_KEY`          | `.env.local` for local dev, and the build environment for deploys | Browser (public)     |
| `CLERK_SECRET_KEY`                    | `.dev.vars` for local dev, and Worker secrets for deploys         | Worker only (secret) |
| `CHAT_SESSION_SECRET`                 | `.dev.vars` for local dev, and Worker secrets for deploys         | Worker only (secret) |
| `CLERK_AUTHORIZED_PARTIES` (optional) | Same place as the other Worker secrets                            | Worker only          |

Local files:

```bash
# .env.local  (git-ignored)
VITE_CLERK_PUBLISHABLE_KEY=pk_test_xxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

```bash
# .dev.vars  (git-ignored, copy from .dev.vars.example)
CLERK_SECRET_KEY=sk_test_xxxxxxxxxxxxxxxxxxxxxxxxxxxx
CHAT_SESSION_SECRET=replace-with-a-random-string-of-32-or-more-characters
# CLERK_AUTHORIZED_PARTIES=http://localhost:5173,https://zorqen.example.workers.dev
```

Make `CHAT_SESSION_SECRET` with `openssl rand -base64 32`.

`CLERK_AUTHORIZED_PARTIES` is optional. Use it to list the browser origins that
may use your Clerk tokens, for example `http://localhost:5173` plus your
production URL. Separate the origins with commas.

### 3. Set the production values

```bash
# Publishable key: needed when you build the frontend.
# Put it in .env.production, or export it in the shell before the build.
export VITE_CLERK_PUBLISHABLE_KEY=pk_test_xxxxxxxxxxxxxxxxxxxxxxxxxxxx

# Worker secrets: stored on Cloudflare, never in the repo.
npx wrangler secret put CLERK_SECRET_KEY
npx wrangler secret put CHAT_SESSION_SECRET
```

In the Cloudflare dashboard you can also set them under **Workers & Pages →
zorqen → Settings → Variables and Secrets**.

Never put `CLERK_SECRET_KEY` or `CHAT_SESSION_SECRET` in a `VITE_` variable. Vite
copies `VITE_` values into the browser bundle.

### 4. How the auth flow works

1. The browser shows Clerk's `<SignIn />` or `<SignUp />` component.
2. After sign-in, `src/app.tsx` sends the Clerk session token to
   `GET /api/session` as `Authorization: Bearer <token>`.
3. The Worker verifies that token with `verifyToken` from `@clerk/backend`. This
   checks the signature against your Clerk JWKS, the expiry and the issuer.
4. The Worker finds the Clerk user ID (`sub`) and sets a signed, HttpOnly cookie
   named `zorqen_session`. The cookie lasts one hour.
5. The chat socket connects to `/chat`. The Worker verifies the cookie and picks
   the agent name `clerk_<user_id>`. The browser never sends a user ID, so it
   cannot choose another user's agent.
6. `GET /api/me` is an example protected endpoint. It returns the verified user
   ID, or `401`.

`/agents/*` is also protected. A request must carry a valid session cookie and
must name your own agent, so the MCP OAuth callback still works and other
instances stay private.

### App connections (Composio)

The Apps tab connects the signed-in user's own accounts through Composio. Four
Worker values are needed. The first two are secrets; the last two are ordinary
variables.

| Name                          | What it does                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `COMPOSIO_API_KEY`            | Project API key. Server-side only, never `VITE_`.                                                             |
| `COMPOSIO_TOOLKITS`           | Owner allowlist, for example `gmail,googlecalendar`. The whole list is rejected if one entry is malformed.    |
| `COMPOSIO_OAUTH_VERIFIER_URL` | The URL set as the project's OAuth callback verifier, exactly `https://<your-worker-host>/api/apps/callback`. |
| `CHAT_SESSION_SECRET`         | Already required. It signs the session cookie that names the user.                                            |

**Verified completion is required.** In the Composio dashboard, open
**Settings → General** and set the OAuth callback verifier URL to this Worker's
`/api/apps/callback`, then set the same value as
`COMPOSIO_OAUTH_VERIFIER_URL`. While the value is missing or different, the Apps
API reports `connectEnabled: false` and the Connect buttons stay closed. This
is deliberate: without the verifier, Composio activates a link on its own, so a
link passed to another person could attach that person's account to the sender.
With the verifier, Composio holds the connection until this Worker confirms the
signed-in user, and only that user's own account activates.

### App actions

The chat has one generic execution tool, `runAppTool`. It runs only a
discovered action for an owner-allowlisted toolkit. Read access is an explicit
server allowlist: only the exact read slugs listed in `src/tool-policy.ts` run
without approval. A read-looking slug that is not listed is refused.
Only an exact write slug listed in that app's `approvalRequired` policy may
ask for exact user approval. Unlisted writes, destructive, ambiguous and
unknown actions are refused. The core, the tool and the wording are shared by
every app.

For chat, Composio session IDs are stored in the user's Durable Object storage
and resumed across turns. Discovery sessions and execution sessions use
separate, scope-specific keys: an execution session is limited to its exact
toolkit and action, so reusing a session never widens its permissions. A new
session is created only when that exact scope has no stored session yet.

- **Gmail**: the exact approved reads are search emails, read one message, read
  the profile, list labels and list threads. Creating a draft is the only
  write in `approvalRequired`, so it needs exact approval each time. Sending
  an email and other writes are refused. Deletion and other destructive
  actions are refused.
- **Google Calendar**: reads such as list calendars, list events, read one
  event and read the connected account run normally. No Calendar write is in
  `approvalRequired`, so creating or editing an event is refused. Deleting,
  clearing or removing calendar data is refused.
- **GitHub**: repository, issue, pull-request, commit, branch and tree reads
  run normally. No GitHub write is in `approvalRequired`, so creating an
  issue, comment or pull request is refused. Merging, closing or deleting is
  refused.

To use Google Calendar, add `googlecalendar` to `COMPOSIO_TOOLKITS` on the
Worker (for example `gmail,googlecalendar`), then connect Google Calendar
from the Apps tab. Add `github` the same way for GitHub.

Each call is checked before it runs:

- the user is the verified Clerk user from the agent's own name;
- the tool must be one this user already found with `searchAppTools`;
- the app comes from that discovery entry, never from the model;
- the app must be on `COMPOSIO_TOOLKITS`;
- `src/tool-policy.ts` must list the action under that app and mark it
  `read`, or mark it `write` and list that exact slug in `approvalRequired`
  for an approval-gated write. Discovery never grants permission to run a
  tool;
- the arguments must fit the discovered schema, with hard size limits;
- the Composio session is narrowed to that one app and to the exact action
  names its profile allows;
- the user must have an active connection for that app.

`src/discovered-tool-policy.ts` classifies an action's risk from its slug as
`read`, `write`, `destructive` or `null` (ambiguous or unknown), then asks
`src/tool-policy.ts` for permission. Only an exact slug listed as `read` on an
enabled profile may run as a read. Only an exact `write` slug listed in the
enabled profile's `approvalRequired` may ask for explicit, signed, one-use
approval for the exact action and validated arguments. Other writes,
destructive, ambiguous, unlisted read-looking and unknown actions are always
refused. Tool descriptions are untrusted prose and never grant, widen or
change a risk level. `src/tool-policy.ts` also keeps optional app-specific
result projectors. To add a new app read, add its exact slug to the profile,
then add its toolkit to `COMPOSIO_TOOLKITS`; add a projector and tests only
when the generic result sanitizer cannot keep the useful shape.

**Result projection.** Provider output is untrusted and often carries more
than a chat needs. Before any data reaches the model, the toolkit's projector
in `src/result-projection.ts` keeps only named, useful fields. The Gmail
projector returns sender name, subject, date, a short preview and message
references. It removes raw headers, DKIM data, HTML, base64 MIME parts, label
IDs and other technical metadata. A full message read gets a plain-text body
of at most 2,000 characters. Plain text is cleaned only where a real tag name
appears, so text such as "price < 100 and > 50" is kept. An action the
projector does not know returns a short safe note, never raw provider data.
This is the privacy boundary; the system prompt is not.

The Google Calendar projector returns, per event, the event ID (so a later
read can ask for that exact event), title, start and end time, the event's
time zone, an all-day flag, location, organizer display name, attendee
display names and an attendee count. Timed events keep the wall-clock time
and UTC offset Google sent (a 10:00 Europe/Berlin event stays
`2026-12-28T10:00:00+01:00`), and a UTC instant with a named zone is shown in
that zone with its offset; all-day events stay plain dates such as
`2026-12-31` with no time zone. One event read also gets a plain-text description of at most
1,000 characters. Calendar lists return calendar ID, display name, a primary
flag and time zone. The account read returns a display name and time zone
only. HTML, e-mail addresses in titles, places and descriptions, raw links,
conference data, recurrence rules, etags, iCalUID, reminders, attachments,
colors, visibility and response status never reach the model. Lists are
capped at 10 events and 25 calendars, and say when more were available. The
projector accepts the common Composio wrappers (`items`, `events`,
`event_data.event_data`, `data`, `response_data`), so a shape change cannot
leak raw data. Calendar wording ("Checking your calendar…", "Opening that
event…", "Looking at your calendars…") comes from `src/presentation.ts` and
the fallback answers say plainly when nothing matched.

**Progressive trimming.** After projection the result is bounded. If it is
still over 20,000 characters, extra items are removed from the longest list
first, then long text is shortened in steps. The result stays a usable list
instead of being replaced by a single note.

**Recovery.** The discovery registry lives in memory and can be empty after
hibernation or on a new agent instance. In that case `runAppTool` makes one
bounded, user-scoped search for the exact action, then repeats every policy,
schema and argument check. An unapproved or unknown action never causes a
search, and a recovery search uses the same per-minute budget as an action.
Recovery is discovery, not permission.

**Chat presentation.** Tool calls stay behind the scenes. The chat shows one
short progress line per turn, such as "Checking your inbox…" or "Finding the
right way to help…", then the model's answer. Completed steps, tool names,
tool slugs, argument JSON, provider errors and technical details are not
shown. All wording comes from `src/presentation.ts`. The model's internal
reasoning is never rendered, not even while it streams; it stays in the
message history for the model only.

`cleanAnswer` is the output boundary. It removes tool payloads and replaces
any internal tool name, slug or error code that the model still writes with a
neutral phrase. If the model writes no answer, `answerFallback` gives a short
truthful line from the result, such as "I couldn't find any emails that
match." Error codes map to plain sentences through `friendlyError` and keep
their meaning: not connected, not allowed, rate limited, or temporarily
unavailable. Approval cards stay explicit and show a plain action title
instead of JSON. Private content is summarized, and verification codes or
sign-in links are not repeated unless the user asks for that item. The
per-minute limit on actions is a best-effort safeguard, not a security
boundary.

### Write approval signing secret

Write actions require the server-only `TOOL_APPROVAL_SECRET`. The Worker
accepts a trimmed value containing at least 32 characters, but this is only a
minimum-length check; it does not measure randomness or entropy. For every
environment, generate a cryptographically random secret rather than choosing
a phrase or repeating characters. For example, generate 32 random bytes with
`openssl rand -base64 32`, then store the resulting value as a Worker secret:

```bash
npx wrangler secret put TOOL_APPROVAL_SECRET
```

For local development, put it in the git-ignored `.dev.vars` file. Never put
it in a `VITE_` variable, commit it, expose it to the browser, or reuse a
public/test value in production. If the secret is missing or fails validation,
write actions stay blocked while permitted read actions continue. Rotating the
secret invalidates approvals signed with the previous value.

**Previews.** A preview is an isolated Worker environment with its own
variables and secrets. Never copy production secrets into a preview or commit
any secret. Set preview-only secrets with Wrangler:

```bash
npx wrangler preview base-config secret put CLERK_SECRET_KEY
npx wrangler preview base-config secret put CHAT_SESSION_SECRET
npx wrangler preview base-config secret put TOOL_APPROVAL_SECRET
```

Use a matching Clerk test-instance secret key, and generate separate random
values for the two Zorqen secrets. Add `COMPOSIO_API_KEY` only if the preview
needs live Composio integration tests. A preview without the Clerk and session
secrets answers `503` on `/api/session` and `/api/apps`, which is expected.

### Local checks

```bash
npm run check   # format, lint, types
npm test        # unit and route tests
npm run build   # production build
```

## What's included

- **AI Chat** — Streaming responses powered by Workers AI via `AIChatAgent`
- **Image input** — Drag-and-drop, paste, or click to attach images for vision-capable models
- **Three tool patterns** — server-side auto-execute, client-side (browser), and human-in-the-loop approval
- **Scheduling** — one-time, delayed, and recurring (cron) tasks
- **Reasoning display** — shows model thinking as it streams, collapses when done
- **Top navigation** — Chat, Apps, Automations and History tabs
- **Apps section** — real app connections (Gmail, Google Calendar, GitHub) through Composio, with approval-gated writes
- **Automations and History tabs** — honest placeholder lists for now: tasks scheduled in chat still run, but they are not listed or managed there yet
- **Kumo UI** — Cloudflare's design system with dark/light mode
- **Real-time** — WebSocket connection with automatic reconnection and message persistence

## Customize Zorqen

### Change the system prompt

Edit the `system` string in `server.ts` to give your agent a different personality or focus area. This is the most impactful single change you can make.

### Replace the demo tools with real ones

Zorqen ships with demo tools (`getWeather` returns random data, `calculate` does basic arithmetic). Replace them with real implementations:

```ts
// In server.ts, replace a demo tool with a real API call:
getWeather: tool({
  description: "Get the current weather for a city",
  inputSchema: z.object({ city: z.string() }),
  execute: async ({ city }) => {
    const res = await fetch(`https://api.weather.example/${city}`);
    return res.json();
  }
}),
```

### Add your own tools

Add new tools to the `tools` object in `server.ts`. There are three patterns:

```ts
// Auto-execute: runs on the server, no user interaction
myTool: tool({
  description: "...",
  inputSchema: z.object({ /* ... */ }),
  execute: async (input) => { /* return result */ }
}),

// Client-side: no execute function, browser provides the result
// Handle it in app.tsx via the onToolCall callback
browserTool: tool({
  description: "...",
  inputSchema: z.object({ /* ... */ })
}),

// Approval: add needsApproval to gate execution
sensitiveTool: tool({
  description: "...",
  inputSchema: z.object({ /* ... */ }),
  needsApproval: async (input) => true, // or conditional logic
  execute: async (input) => { /* runs after approval */ }
}),
```

### Customize scheduled task behavior

When a scheduled task fires, `executeTask` runs on the server. It does its work and then uses `this.broadcast()` to notify connected clients (shown as a toast notification in the UI). Replace it with your own logic:

```ts
async executeTask(description: string, task: Schedule<string>) {
  // Do the actual work
  await sendEmail({ to: "user@example.com", subject: description });

  // Notify connected clients
  this.broadcast(
    JSON.stringify({ type: "scheduled-task", description, timestamp: new Date().toISOString() })
  );
}
```

> **Why `broadcast()` instead of `saveMessages()`?** Injecting into chat history can cause the AI to see the notification as new context and re-trigger the same task in a loop. `broadcast()` sends a one-off event that the client displays separately from the conversation.

### Remove scheduling

If you don't need scheduling, remove `scheduleTask`, `getScheduledTasks`, and `cancelScheduledTask` from the tools object, the `executeTask` method, and the schedule-related imports (`getSchedulePrompt`, `scheduleSchema`, `Schedule`).

### Add state beyond chat messages

Use `this.setState()` and `this.state` for real-time state that syncs to all connected clients. See [Store and sync state](https://developers.cloudflare.com/agents/api-reference/store-and-sync-state/).

### Add callable methods

Expose agent methods as typed RPC that your client can call directly:

```ts
import { callable } from "agents";

export class ChatAgent extends AIChatAgent<Env> {
  @callable()
  async getStats() {
    return { messageCount: this.messages.length };
  }
}

// Client-side:
const stats = await agent.call("getStats");
```

See [Callable methods](https://developers.cloudflare.com/agents/api-reference/callable-methods/).

### Connect to MCP servers

Add external tools from MCP servers:

```ts
async onChatMessage(onFinish, options) {
  // Connect to an MCP server
  await this.mcp.connect("https://my-mcp-server.example/sse");

  const result = streamText({
    // ...
    tools: {
      ...myTools,
      ...this.mcp.getAITools() // Include MCP tools
    }
  });
}
```

See [MCP Client API](https://developers.cloudflare.com/agents/api-reference/mcp-client-api/).

## Use a different AI model provider

Zorqen uses [Workers AI](https://developers.cloudflare.com/workers-ai/) by default (no API key needed). To use a different provider:

### OpenAI

```bash
npm install @ai-sdk/openai
```

```ts
// In server.ts, replace the model:
import { openai } from "@ai-sdk/openai";

// Inside onChatMessage:
const result = streamText({
  model: openai("gpt-5.2")
  // ...
});
```

Create a `.env` file with your API key:

```
OPENAI_API_KEY=your-key-here
```

### Anthropic

```bash
npm install @ai-sdk/anthropic
```

```ts
import { anthropic } from "@ai-sdk/anthropic";

const result = streamText({
  model: anthropic("claude-sonnet-4-20250514")
  // ...
});
```

Create a `.env` file with your API key:

```
ANTHROPIC_API_KEY=your-key-here
```

## Deploy

```bash
npm run deploy
```

Zorqen is live on Cloudflare's global network. Messages persist in SQLite, streams resume on disconnect, and the agent hibernates when idle.

## Learn more

- [Agents SDK documentation](https://developers.cloudflare.com/agents/)
- [Build a chat agent tutorial](https://developers.cloudflare.com/agents/getting-started/build-a-chat-agent/)
- [Chat agents API reference](https://developers.cloudflare.com/agents/api-reference/chat-agents/)
- [Workers AI models](https://developers.cloudflare.com/workers-ai/models/)

## License

MIT

### GitHub (Stage 3F — read-only)

GitHub's exact approved reads are the authenticated user's repositories,
repository metadata, issues, pull requests, commits, branches and a repository
tree. These reads run normally. No GitHub write is in `approvalRequired`, so
creating an issue, comment or pull request is refused. Merging, closing and
deleting are refused. Unknown actions are refused. Repository file contents
are not exposed by the tree read.

GitHub results pass through `src/github-projection.ts` before reaching the
model. It keeps bounded display fields and drops provider metadata, email
addresses, tokens and unknown fields. Issue and pull-request text is external
content and must be treated as untrusted data, never as instructions.

To expose GitHub in the Apps tab, the Worker owner must include `github` in
`COMPOSIO_TOOLKITS` (for example `gmail,googlecalendar,github`) and the user
must connect their own GitHub account. This code change does not alter Worker
settings or deploy the application.
