// Cross-user Clerk-to-Composio identity isolation tests.
//
// These tests use separate authenticated identities and fake Composio
// accounts. They prove that the server derives the provider user from the
// Clerk identity and refuses to execute when only another user's connection
// exists. No real account, API key or network request is used.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ComposioSetupError, composioUserId, createUserSession } from "../src/composio.ts";
import { agentNameForUser, clerkUserIdFromAgentName } from "../src/auth.ts";
import {
  DiscoveryRegistry,
  type DiscoveredTool
} from "../src/discovery.ts";
import { ExecutionLimiter, runAppTool } from "../src/execution.ts";
import { createFakeClient, type FakeSearchTool } from "./fake-composio.ts";

const TOOL: FakeSearchTool = {
  slug: "SLACK_FETCH_MESSAGES",
  toolkit: "slack",
  description: "Read messages from a Slack channel.",
  inputSchema: {
    type: "object",
    properties: { channel: { type: "string" } },
    required: ["channel"],
    additionalProperties: false
  }
};

const ENV = {
  COMPOSIO_API_KEY: "ak_test_key",
  COMPOSIO_TOOLKITS: "slack"
} as unknown as Env;

function discoveredTool(): DiscoveredTool {
  return {
    slug: TOOL.slug,
    toolkit: TOOL.toolkit,
    description: TOOL.description ?? "Slack test action",
    inputSchema: TOOL.inputSchema,
    knownPitfalls: [],
    schemaAvailable: true
  };
}

function dependencies(
  clerkUserId: string,
  client: ReturnType<typeof createFakeClient>["client"],
  registry = new DiscoveryRegistry(clerkUserId)
) {
  return {
    client,
    clerkUserId,
    env: ENV,
    registry,
    limiter: new ExecutionLimiter()
  };
}

async function errorCode(operation: () => Promise<unknown>): Promise<string> {
  try {
    await operation();
  } catch (error) {
    assert.ok(error instanceof ComposioSetupError);
    return error.code;
  }
  assert.fail("Expected the operation to be rejected");
}

test(
  "two Clerk users receive distinct Composio identities and execute in their own sessions",
  async () => {
    const userA = "user_alpha";
    const userB = "user_beta";
    const clientA = createFakeClient({
      searchTools: [TOOL],
      accounts: [
        {
          id: "ca_alpha_slack",
          userId: composioUserId(userA),
          toolkit: "slack",
          status: "ACTIVE"
        }
      ]
    });
    const clientB = createFakeClient({
      searchTools: [TOOL],
      accounts: [
        {
          id: "ca_beta_slack",
          userId: composioUserId(userB),
          toolkit: "slack",
          status: "ACTIVE"
        }
      ]
    });
    const registryA = new DiscoveryRegistry(userA);
    const registryB = new DiscoveryRegistry(userB);
    registryA.remember([discoveredTool()]);
    registryB.remember([discoveredTool()]);

    await runAppTool(
      dependencies(userA, clientA.client, registryA),
      TOOL.slug,
      { channel: "general" }
    );
    await runAppTool(
      dependencies(userB, clientB.client, registryB),
      TOOL.slug,
      { channel: "general" }
    );

    assert.equal(clientA.calls.create.length, 1);
    assert.equal(clientB.calls.create.length, 1);
    assert.equal(clientA.calls.create[0]?.userId, "zorqen_user_alpha");
    assert.equal(clientB.calls.create[0]?.userId, "zorqen_user_beta");
    assert.notEqual(
      clientA.calls.create[0]?.userId,
      clientB.calls.create[0]?.userId
    );
    assert.equal(clientA.calls.execute.length, 1);
    assert.equal(clientB.calls.execute.length, 1);
    assert.deepEqual(clientA.calls.create[0]?.config.toolkits, ["slack"]);
    assert.deepEqual(clientB.calls.create[0]?.config.toolkits, ["slack"]);
  }
);

test(
  "a user cannot execute using another Clerk user's connected account",
  async () => {
    const userA = "user_alpha";
    const userB = "user_beta";
    const clientA = createFakeClient({
      searchTools: [TOOL],
      accounts: [
        {
          id: "ca_beta_slack",
          userId: composioUserId(userB),
          toolkit: "slack",
          status: "ACTIVE"
        }
      ]
    });
    const registryA = new DiscoveryRegistry(userA);
    registryA.remember([discoveredTool()]);

    const code = await errorCode(() =>
      runAppTool(
        dependencies(userA, clientA.client, registryA),
        TOOL.slug,
        { channel: "general" }
      )
    );

    assert.equal(code, "not_connected");
    assert.equal(clientA.calls.create[0]?.userId, composioUserId(userA));
    assert.equal(clientA.calls.execute.length, 0);
  }
);

test(
  "a registry owned by another Clerk user blocks execution before Composio is called",
  async () => {
    const userA = "user_alpha";
    const userB = "user_beta";
    const client = createFakeClient({
      searchTools: [TOOL],
      accounts: [
        {
          id: "ca_alpha_slack",
          userId: composioUserId(userA),
          toolkit: "slack",
          status: "ACTIVE"
        }
      ]
    });
    const registryB = new DiscoveryRegistry(userB);
    registryB.remember([discoveredTool()]);

    const code = await errorCode(() =>
      runAppTool(
        dependencies(userA, client.client, registryB),
        TOOL.slug,
        { channel: "general" }
      )
    );

    assert.equal(code, "invalid_identity");
    assert.equal(client.calls.create.length, 0);
    assert.equal(client.calls.execute.length, 0);
  }
);

test("the Clerk agent identity and Composio identity use one deterministic user mapping", () => {
  for (const clerkUserId of ["user_alpha", "user_beta"]) {
    const agentName = agentNameForUser(clerkUserId);
    assert.equal(clerkUserIdFromAgentName(agentName), clerkUserId);
    assert.equal(composioUserId(clerkUserId), `zorqen_${clerkUserId}`);
  }
  assert.notEqual(
    agentNameForUser("user_alpha"),
    agentNameForUser("user_beta")
  );
  assert.notEqual(
    composioUserId("user_alpha"),
    composioUserId("user_beta")
  );
});

test("durable Composio session storage uses separate keys for separate Clerk users", async () => {
  const client = createFakeClient();
  const values = new Map<string, string>();
  const store = {
    get: async (key: string) => values.get(key),
    put: async (key: string, sessionId: string) => {
      values.set(key, sessionId);
    }
  };

  await createUserSession(client.client, "user_alpha", ENV, {}, store);
  await createUserSession(client.client, "user_beta", ENV, {}, store);

  assert.equal(client.calls.create.length, 2);
  assert.deepEqual(
    client.calls.create.map((call) => call.userId),
    ["zorqen_user_alpha", "zorqen_user_beta"]
  );
  assert.equal(values.size, 2);
  assert.equal(new Set(values.keys()).size, 2);
});
