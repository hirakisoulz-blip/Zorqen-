import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ExecutionSchemaError,
  validateExecutionArguments
} from "../src/execution-core/arguments.ts";

function expectCode(
  operation: () => unknown,
  code: "schema_unavailable" | "invalid_arguments"
): void {
  assert.throws(
    operation,
    (error: unknown) =>
      error instanceof ExecutionSchemaError && error.code === code
  );
}

test(
  "validates standard composition keywords and preserves values unchanged",
  () => {
    const schema = {
      type: "object",
      properties: {
        query: {
          allOf: [
            { type: "string", minLength: 3 },
            { type: "string", pattern: "github" }
          ]
        },
        source: {
          anyOf: [
            { type: "string", const: "github" },
            { type: "string", const: "notifications" }
          ]
        },
        limit: { type: "integer", minimum: 1, maximum: 10 }
      },
      required: ["query"],
      additionalProperties: false
    };
    const input = {
      query: "github notifications",
      source: "github",
      limit: 5
    };
    const result = validateExecutionArguments(schema, input);
    assert.deepEqual(result, input);
    assert.equal(result, input, "the original argument object is preserved");
  }
);

test("supports local JSON Schema references and oneOf", () => {
  const schema = {
    type: "object",
    definitions: {
      address: {
        type: "string",
        format: "email"
      }
    },
    properties: {
      recipient: { $ref: "#/definitions/address" },
      mode: {
        oneOf: [
          { const: "plain" },
          { const: "html" }
        ]
      }
    },
    required: ["recipient", "mode"],
    additionalProperties: false
  };
  assert.deepEqual(
    validateExecutionArguments(schema, {
      recipient: "person@example.com",
      mode: "plain"
    }),
    {
      recipient: "person@example.com",
      mode: "plain"
    }
  );
  expectCode(
    () =>
      validateExecutionArguments(schema, {
        recipient: "not-an-email",
        mode: "plain"
      }),
    "invalid_arguments"
  );
});

test("enforces string, numeric, array and object constraints", () => {
  const schema = {
    type: "object",
    properties: {
      subject: { type: "string", minLength: 4, maxLength: 12 },
      page: { type: "integer", minimum: 1, maximum: 5 },
      labels: {
        type: "array",
        minItems: 1,
        maxItems: 2,
        items: { type: "string", pattern: "^[a-z]+$" }
      },
      options: {
        type: "object",
        properties: { includeSpam: { type: "boolean" } },
        required: ["includeSpam"],
        additionalProperties: false
      }
    },
    required: ["subject", "page", "labels", "options"],
    additionalProperties: false
  };
  const good = {
    subject: "GitHub",
    page: 2,
    labels: ["updates"],
    options: { includeSpam: false }
  };
  assert.deepEqual(validateExecutionArguments(schema, good), good);
  expectCode(
    () => validateExecutionArguments(schema, { ...good, page: 0 }),
    "invalid_arguments"
  );
  expectCode(
    () =>
      validateExecutionArguments(schema, {
        ...good,
        labels: ["updates", "Bad Label", "extra"]
      }),
    "invalid_arguments"
  );
});

test(
  "does not coerce types, add defaults, or remove additional properties",
  () => {
    const schema = {
      type: "object",
      properties: {
        count: { type: "integer", default: 3 },
        enabled: { type: "boolean" }
      },
      required: ["count"],
      additionalProperties: false
    };
    expectCode(
      () => validateExecutionArguments(schema, { count: "3" }),
      "invalid_arguments"
    );
    expectCode(
      () => validateExecutionArguments(schema, { count: 3, unknown: true }),
      "invalid_arguments"
    );
  }
);

test(
  "allows schema-declared additional properties but blocks identity overrides",
  () => {
    const schema = {
      type: "object",
      properties: {
        filters: {
          type: "object",
          additionalProperties: { type: "string" }
        }
      },
      required: ["filters"],
      additionalProperties: true
    };
    assert.deepEqual(
      validateExecutionArguments(schema, {
        filters: { label: "important", from: "github" },
        providerOption: "safe"
      }),
      {
        filters: { label: "important", from: "github" },
        providerOption: "safe"
      }
    );
    expectCode(
      () =>
        validateExecutionArguments(schema, {
          filters: { user_id: "other-user" }
        }),
      "invalid_arguments"
    );
    expectCode(
      () =>
        validateExecutionArguments(schema, {
          filters: { label: "ok" },
          session_id: "attacker-session"
        }),
      "invalid_arguments"
    );
  }
);

test(
  "rejects unsupported or unresolved schemas rather than ignoring constraints",
  () => {
    expectCode(
      () =>
        validateExecutionArguments(
          {
            type: "object",
            properties: { query: { type: "string" } },
            x_provider_constraint: "must-be-understood"
          },
          { query: "hello" }
        ),
      "schema_unavailable"
    );
    expectCode(
      () =>
        validateExecutionArguments(
          {
            type: "object",
            properties: {
              query: { $ref: "https://example.invalid/schema.json" }
            }
          },
          { query: "hello" }
        ),
      "schema_unavailable"
    );
    expectCode(
      () => validateExecutionArguments({ type: "object" }, {}),
      "schema_unavailable"
    );
  }
);

test("applies hard bounds before provider execution", () => {
  const schema = {
    type: "object",
    properties: {
      query: { type: "string" },
      values: { type: "array", items: { type: "string" } }
    },
    additionalProperties: false
  };
  expectCode(
    () =>
      validateExecutionArguments(schema, { query: "x".repeat(2001) }),
    "invalid_arguments"
  );
  expectCode(
    () =>
      validateExecutionArguments(schema, {
        query: "ok",
        values: Array.from({ length: 51 }, () => "x")
      }),
    "invalid_arguments"
  );
  expectCode(
    () =>
      validateExecutionArguments(
        schema,
        { query: "ok" },
        { maxCharacters: 4 }
      ),
    "invalid_arguments"
  );
});
