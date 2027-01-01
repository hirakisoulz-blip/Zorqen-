import assert from "node:assert/strict";
import { test } from "node:test";
import { ViaSocketClient, ViaSocketError, signViaSocketToken } from "../src/viasocket.ts";

const ENV = {
  VIASOCKET_ORG_ID: "org_test",
  VIASOCKET_PROJECT_ID: "project_test",
  VIASOCKET_EMBED_SECRET: "a-test-secret-that-is-not-a-real-key"
};

function decodePart(value: string): Record<string, unknown> {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

test("customer JWT uses HS256 and the verified Clerk ID as unique_identifier", async () => {
  const token = await signViaSocketToken("user_alpha", ENV);
  const [header, payload, signature] = token.split(".");
  assert.equal(decodePart(header!).alg, "HS256");
  assert.equal(decodePart(payload!).org_id, "org_test");
  assert.equal(decodePart(payload!).project_id, "project_test");
  assert.equal(decodePart(payload!).unique_identifier, "user_alpha");
  assert.ok(signature && signature.length > 20);
});

test("invalid Clerk identities and missing provider secrets fail closed", async () => {
  await assert.rejects(
    () => signViaSocketToken("bad user id", ENV),
    (error: unknown) => error instanceof ViaSocketError && error.code === "invalid_identity"
  );
  await assert.rejects(
    () => signViaSocketToken("user_alpha", { VIASOCKET_ORG_ID: "org" }),
    (error: unknown) => error instanceof ViaSocketError && error.code === "not_configured"
  );
});

test("connect link sends the signed customer token and opaque state", async () => {
  let requestUrl = "";
  let requestInit: RequestInit | undefined;
  const client = new ViaSocketClient(ENV, async (input, init) => {
    requestUrl = String(input);
    requestInit = init;
    return Response.json({ data: { url: "https://connect.viasocket.com/once", expires_at: "later" } });
  });
  const result = await client.createConnectLink(
    "user_alpha",
    "gmail",
    "https://zorqen.example/api/apps/callback",
    "state_nonce_123"
  );
  assert.equal(requestUrl, "https://flow-api.viasocket.com/embed/connect-link");
  assert.equal(result.url, "https://connect.viasocket.com/once");
  assert.equal(new Headers(requestInit?.headers).get("authorization")?.split(".").length, 3);
  assert.deepEqual(JSON.parse(String(requestInit?.body)), {
    app: "gmail",
    return_to: "https://zorqen.example/api/apps/callback",
    state: "state_nonce_123"
  });
});

test("auth_id must exist in the current Clerk user's connection list", async () => {
  const client = new ViaSocketClient(ENV, async () =>
    Response.json({ data: [{ id: "auth_owned", service_id: "gmail" }] })
  );
  assert.equal((await client.assertOwnsConnection("user_alpha", "auth_owned")).id, "auth_owned");
  await assert.rejects(
    () => client.assertOwnsConnection("user_alpha", "auth_other"),
    (error: unknown) => error instanceof ViaSocketError && error.code === "connection_not_owned"
  );
});

test("connection list ignores malformed provider rows", async () => {
  const client = new ViaSocketClient(ENV, async () =>
    Response.json({ data: [{ id: "auth_one" }, null, { name: "missing id" }, { auth_id: "auth_two" }] })
  );
  assert.deepEqual((await client.listConnections("user_alpha")).map((row) => row.id), ["auth_one", "auth_two"]);
});

test("action execution pins the requested version and rejects provider failure envelopes", async () => {
  let body: Record<string, unknown> = {};
  const client = new ViaSocketClient(ENV, async (_input, init) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({ success: true, data: { messages: [] } });
  });
  const result = await client.runAction("server_script_id", "Search_Emails", "v12", { query: "in:inbox" });
  assert.deepEqual(body, { action: "Search_Emails", version: "v12", inputData: { query: "in:inbox" } });
  assert.deepEqual(result, { success: true, data: { messages: [] } });

  const failed = new ViaSocketClient(ENV, async () => Response.json({ success: false, errorMsg: { message: "private provider detail" } }));
  await assert.rejects(
    () => failed.runAction("server_script_id", "Search_Emails", "v12", { query: "in:inbox" }),
    (error: unknown) => error instanceof ViaSocketError && error.code === "provider_rejected" && !error.message.includes("private provider detail")
  );
});
