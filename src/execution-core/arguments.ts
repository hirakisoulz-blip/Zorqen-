import Ajv, { type AnySchema, type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";

export type ExecutionSchemaErrorCode =
  | "schema_unavailable"
  | "invalid_arguments";

export class ExecutionSchemaError extends Error {
  readonly code: ExecutionSchemaErrorCode;

  constructor(code: ExecutionSchemaErrorCode, message: string) {
    super(message);
    this.name = "ExecutionSchemaError";
    this.code = code;
  }
}

export interface ArgumentLimits {
  maxCharacters: number;
  maxStringLength: number;
  maxArrayItems: number;
  maxObjectKeys: number;
  maxDepth: number;
  maxSchemaCharacters: number;
}

export const DEFAULT_ARGUMENT_LIMITS: Readonly<ArgumentLimits> = {
  maxCharacters: 8000,
  maxStringLength: 2000,
  maxArrayItems: 50,
  maxObjectKeys: 30,
  maxDepth: 6,
  maxSchemaCharacters: 32000
};

const FORBIDDEN_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "user",
  "user_id",
  "userId",
  "clerk_user_id",
  "clerkUserId",
  "account",
  "account_id",
  "accountId",
  "connected_account",
  "connected_account_id",
  "connectedAccountId",
  "session",
  "session_id",
  "sessionId",
  "toolkit",
  "toolkits",
  "tool_slug",
  "toolSlug",
  "proxy_execute",
  "proxyExecute",
  "meta_tool",
  "metaTool"
]);

type PlainRecord = Record<string, unknown>;

function isPlainRecord(value: unknown): value is PlainRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function schemaFailure(): ExecutionSchemaError {
  return new ExecutionSchemaError(
    "schema_unavailable",
    "This action's input schema cannot be safely validated. Nothing was run."
  );
}

function argumentFailure(): ExecutionSchemaError {
  return new ExecutionSchemaError(
    "invalid_arguments",
    "The supplied arguments do not match this action's input schema. " +
    "Nothing was run."
  );
}

function assertSafeJsonValue(
  value: unknown,
  limits: ArgumentLimits,
  depth: number
): void {
  if (depth > limits.maxDepth) throw argumentFailure();

  if (typeof value === "string") {
    if (value.length > limits.maxStringLength) throw argumentFailure();
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw argumentFailure();
    return;
  }
  if (
    value === null ||
    typeof value === "boolean"
  ) {
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > limits.maxArrayItems) throw argumentFailure();
    for (const item of value) {
      assertSafeJsonValue(item, limits, depth + 1);
    }
    return;
  }
  if (isPlainRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length > limits.maxObjectKeys) throw argumentFailure();
    for (const key of keys) {
      if (FORBIDDEN_KEYS.has(key)) throw argumentFailure();
      assertSafeJsonValue(value[key], limits, depth + 1);
    }
    return;
  }
  throw argumentFailure();
}

const validator = new Ajv({
  allErrors: false,
  allowUnionTypes: true,
  coerceTypes: false,
  messages: false,
  ownProperties: true,
  removeAdditional: false,
  strict: true,
  useDefaults: false,
  validateFormats: true,
  validateSchema: true
});
addFormats(validator);

const compiledSchemas = new WeakMap<object, ValidateFunction>();

function compileSchema(
  schema: PlainRecord,
  limits: ArgumentLimits
): ValidateFunction {
  const cached = compiledSchemas.get(schema);
  if (cached) return cached;

  let encoded: string;
  try {
    encoded = JSON.stringify(schema);
  } catch {
    throw schemaFailure();
  }
  if (!encoded || encoded.length > limits.maxSchemaCharacters) {
    throw schemaFailure();
  }

  const properties = schema.properties;
  if (!isPlainRecord(properties)) throw schemaFailure();

  if (
    schema.type !== undefined &&
    schema.type !== "object" &&
    !(Array.isArray(schema.type) && schema.type.includes("object"))
  ) {
    throw schemaFailure();
  }

  try {
    const compiled = validator.compile(schema as AnySchema);
    compiledSchemas.set(schema, compiled);
    return compiled;
  } catch {
    // Unsupported dialects, unknown keywords, unresolved refs and malformed
    // provider schemas fail closed without exposing provider details.
    throw schemaFailure();
  }
}

/**
 * Validate without coercing, defaulting, deleting, or rewriting arguments.
 * Supports standard JSON Schema constructs handled by Ajv (including
 * allOf/anyOf/oneOf, local $ref, formats, patterns and numeric/string bounds).
 * Remote references and unsupported schema keywords fail closed.
 */
export function validateExecutionArguments(
  schema: Record<string, unknown>,
  raw: unknown,
  overrides: Partial<ArgumentLimits> = {}
): PlainRecord {
  const limits: ArgumentLimits = {
    ...DEFAULT_ARGUMENT_LIMITS,
    ...overrides
  };
  const value = raw === undefined || raw === null ? {} : raw;
  if (!isPlainRecord(value)) throw argumentFailure();

  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw argumentFailure();
  }
  if (!encoded || encoded.length > limits.maxCharacters) {
    throw argumentFailure();
  }

  assertSafeJsonValue(value, limits, 0);

  const validate = compileSchema(schema, limits);
  if (!validate(value)) throw argumentFailure();

  // The validated object is returned unchanged: no field renaming, coercion,
  // default insertion, or removal of provider-defined arguments.
  return value;
}
