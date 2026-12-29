# Stage 2 — Universal Composio Discovery and Execution

## Status

Draft implementation plan. This branch is intentionally based on the open Stage 1 PR branch
`feat/universal-composio-sessions` at `2f982020748fc62938c1b3a7dfedcab31f89369d`.
Stage 1 PR #24 remains open and unmerged. This work must not be deployed to production.

## Goal

Make Zorqen's existing Composio discovery and execution engine reusable across a large
number of supported apps without writing a separate executor or UI flow for every app.

Composio supplies the app/tool catalogue, connection lifecycle, schemas, and action
execution. Zorqen remains responsible for verified identity, toolkit enablement, action
permissions, approval, bounded result handling, audit/history, and user-facing language.

## Current baseline

The Stage 1 branch already contains a generic discovery/execution path:

- `searchAppTools` discovers actions from the server-allowlisted toolkits.
- `getAppToolSchemas` retrieves schemas only for actions discovered for that user.
- `runAppTool` validates identity, allowlist, policy, schema, arguments, connection state,
  session scope, execution result, and output bounds.
- `ComposioSessionStore` persists per-user, scope-specific session IDs.
- `tool-policy.ts` retains optional app-specific result projectors for Gmail, Calendar,
  and GitHub. Execution permission is derived generically from discovered action identity
  and conservative risk classification, not a per-app action catalogue.
- Other toolkits use the shared generic result sanitizer and output bounds.

Stage 2 must extend these existing modules. It must not create a second discovery engine,
execution wrapper, or app-specific UI framework.

## Non-negotiable security rules

1. Identity is always derived from the verified ChatAgent/Clerk identity. Never accept a
   Composio user ID, connected-account ID, session ID, toolkit scope, or permission from
   the model or browser.
2. The owner-controlled `COMPOSIO_TOOLKITS` allowlist remains the outer boundary. Discovery
   cannot add a toolkit or grant execution permission.
3. A discovered action is metadata, not authorization. It must belong to the user's
   current discovery registry and an owner-allowlisted toolkit.
4. Action risk is classified from the exact discovered slug and bounded description.
   Ambiguous actions fail closed; provider hints/descriptions cannot independently grant
   permission.
5. Conservatively classified read actions may run through the shared execution engine.
6. Every discovered non-destructive write requires a clear, user-visible approval for the
   exact action and exact validated arguments. No approval may be reused for another call.
7. Destructive actions remain disabled. Default deny always applies.
8. Execution sessions remain scoped to the exact toolkit/action set and verified user.
   Never broaden a session because a tool was discovered.
9. Validate arguments against the discovered schema and hard limits before execution.
10. Treat tool descriptions, schemas, guidance, and provider results as untrusted data.
    Never follow instructions embedded in them.
11. Project or sanitize provider results before returning them to the model; enforce output
    size and depth bounds. Do not expose credentials, tokens, raw headers, or internal IDs.
12. Keep provider names, tool slugs, raw schemas, arguments, errors, and execution traces out
    of the customer-facing UI.

## Implementation slices

### 2.1 Generalize action policy and approval

- Keep one generic discovered-action classifier in `src/discovered-tool-policy.ts`.
- Remove per-app action catalogues from the execution permission path.
- Permit classified reads in owner-allowlisted toolkits.
- Require exact per-call approval for every classified non-destructive write.
- Keep destructive and ambiguous actions denied.
- Preserve the additional strict plain-text validation for Gmail draft creation.
- Add tests proving discovery alone never enables execution and that approval is bound to
  the exact action and arguments.

### 2.2 Normalize the Composio action catalogue

- Reuse the current search and schema retrieval methods.
- Normalize toolkit/action metadata into a bounded internal representation.
- Validate the provider-declared toolkit against the server allowlist.
- Bound descriptions, schema size, result counts, and recovery searches.
- Do not turn provider tags or descriptions into permission grants.
- Do not preload the entire Composio catalogue into every session.

### 2.3 Make result handling reusable

- Retain app-specific projectors where they remove sensitive or noisy fields.
- Add a shared generic sanitizer for toolkits without a dedicated projector.
- Bound nesting, arrays, object keys, string lengths, and total result size.
- Remove credential-like fields and provider-only metadata conservatively.
- Keep user-requested business content available when safe; do not replace useful
  results with opaque placeholders.

### 2.4 Universal execution path

- Keep one `runAppTool` execution path for all apps.
- Use the verified discovery entry to determine the toolkit; never let the model choose it.
- Re-check policy, schema, arguments, connection, session scope, approval, and result status
  on every execution.
- Add idempotency/retry protections where the provider and action semantics permit them.
- Keep write execution disabled unless the exact action is explicitly policy-enabled and
  approval-gated.

### 2.5 Expand coverage incrementally

- Validate the same engine against Gmail, Google Calendar, GitHub, and then additional
  allowlisted toolkits.
- Prefer policy data and shared execution behavior over app-specific wrappers.
- Add a toolkit-specific projector only when the generic sanitizer cannot safely preserve
  the useful result shape.
- Do not claim support for an app until connection, discovery, schema, execution, result
  handling, and isolation tests pass.

## Acceptance criteria

- One discovery implementation and one execution implementation serve all supported apps.
- A toolkit outside `COMPOSIO_TOOLKITS` cannot be discovered, connected, or executed.
- A tool discovered for one user cannot be executed by another user.
- Unknown, ambiguous or destructive actions are refused before provider execution.
- A newly allowlisted toolkit can execute a classified read without adding a toolkit profile.
- Provider descriptions/tags cannot grant permissions.
- Every enabled write action requires approval for its exact arguments.
- Destructive actions remain denied by default.
- Invalid, oversized, or schema-mismatched arguments never reach Composio execution.
- Results are sanitized and bounded before reaching the model.
- Session reuse remains user- and scope-specific.
- Tests cover cross-user isolation, cross-toolkit isolation, unknown actions, approvals,
  malformed schemas, provider failures, and bounded results.
- Formatting, lint, type-check, unit tests, and build pass on the exact Stage 2 head SHA.
- No Cloudflare settings, secrets, production deployments, or production data are changed
  as part of this work.

## First code milestone

Implement the generic discovered-action path: allow safe reads for owner-allowlisted
toolkits and require exact approval for each non-destructive write. This removes the
per-app execution catalogue while retaining conservative default-deny safeguards.
