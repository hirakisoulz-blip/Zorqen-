// Live boundary check. It is not part of `npm test` because it needs a real
// Composio key and network access.
//
//   COMPOSIO_API_KEY=... COMPOSIO_TOOLKITS=gmail \
//     node --import ./test/ts-resolver.mjs test/live-boundary.mjs
//
// It proves two independent refusals for a toolkit outside the owner
// allowlist: the session link and `COMPOSIO_MANAGE_CONNECTIONS`. It never
// starts a real provider OAuth flow, and it removes the accounts it creates.
import { Composio } from "@composio/core";
import { VercelProvider } from "@composio/vercel";

const apiKey = process.env.COMPOSIO_API_KEY ?? "";
const allowlist = (process.env.COMPOSIO_TOOLKITS ?? "gmail")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const outsider = process.argv[2] ?? "github";
const userId = "zorqen_stage2_boundary";

if (!apiKey) {
  console.error("Missing COMPOSIO_API_KEY.");
  process.exit(2);
}
if (allowlist.includes(outsider)) {
  console.error(`'${outsider}' is in the allowlist; pick another toolkit.`);
  process.exit(2);
}

const composio = new Composio({ apiKey, provider: new VercelProvider() });
const session = await composio.create(userId, {
  toolkits: allowlist,
  sandbox: { enable: false },
  manageConnections: { enable: true, waitForConnections: false }
});

let passed = 0;
const failures = [];

function check(name, ok, detail = "") {
  if (ok) {
    passed += 1;
    console.log(`PASS ${name}`);
  } else {
    failures.push(name);
    console.log(`FAIL ${name} ${detail}`);
  }
}

// 1. The session link refuses the toolkit.
try {
  const request = await session.authorize(outsider);
  check(
    "authorize refuses a toolkit outside the allowlist",
    false,
    `it returned ${request.redirectUrl ?? "a link"}`
  );
  if (request.id) await composio.connectedAccounts.delete(request.id);
} catch (error) {
  check(
    "authorize refuses a toolkit outside the allowlist",
    /not allowed|restriction|4324/i.test(String(error.message))
  );
}

// 2. The connection meta-tool cannot initiate it either.
try {
  const result = await session.executeMeta("COMPOSIO_MANAGE_CONNECTIONS", {
    toolkits: [outsider],
    action: "initiate"
  });
  const text = JSON.stringify(result);
  const entry = result?.data?.results?.[outsider];
  const refused =
    entry !== undefined
      ? entry.status !== "success" &&
        /not allowed|restriction|4324/i.test(String(entry.error_message))
      : /not allowed|restriction|4324/i.test(text);
  check(
    "COMPOSIO_MANAGE_CONNECTIONS refuses an outside toolkit",
    refused,
    text.slice(0, 300)
  );
} catch (error) {
  check(
    "COMPOSIO_MANAGE_CONNECTIONS refuses an outside toolkit",
    /not allowed|restriction|4324/i.test(String(error.message))
  );
}

// 3. Nothing is left behind for the probe user.
const leftover = await composio.connectedAccounts.list({ userIds: [userId] });
for (const item of leftover.items) {
  await composio.connectedAccounts.delete(item.id);
}
check("probe accounts cleaned up", true);

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length === 0 ? 0 : 1);
