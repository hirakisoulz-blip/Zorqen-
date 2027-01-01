# Zorqen execution rebuild — clean-room charter

## Decision

This branch is the clean-room replacement for Zorqen's current app-action execution path.

The existing implementation on `main` remains untouched while this replacement is designed and built. Do not copy the current execution pipeline into the new implementation and do not layer additional fixes onto it.

## Explicitly out of scope for replacement

Preserve the existing product foundations unless a concrete dependency requires a separately reviewed change:

- Clerk authentication and verified server-side user identity.
- The exact verified Clerk user ID is the canonical Composio user ID; do not add a prefix or accept a client/model-supplied identity.
- Composio app connections and connection-management UX.
- Apps, Chat, Automations and History product surfaces.
- Existing server-only secret handling and deployment configuration.
- Existing per-user data isolation.

## Clean-room requirements

The new execution design must be specified before implementation and must satisfy all of these:

1. **One authoritative action contract:** the exact action identifier and its complete input schema must travel together from discovery to execution without lossy transformation or stale registry substitution.
2. **No model-controlled identity or scope:** user identity, connected account, toolkit allowlist and authorization context are derived and enforced server-side.
3. **One documented execution path:** choose the supported Composio execution API only after checking the installed SDK and current official documentation. Avoid a custom meta-tool/session orchestration layer unless it is demonstrably required.
4. **Schema-correct inputs:** validate against the actual action schema using a compatible validator. Do not silently discard constraints or guess missing required values.
5. **Clear authorization:** reads and writes have explicit policy. Any write requiring confirmation must receive user approval before execution; destructive or ambiguous actions remain blocked.
6. **Honest outcomes:** distinguish rejected-before-run, provider failure, pending user input, and confirmed completion. Never report success without a confirmed result.
7. **Safe result projection:** return only useful, bounded app data; treat connected-app content as untrusted and never expose credentials or internal execution details.
8. **Per-user isolation and replay safety:** session/continuation state must be bound to the authenticated user, expire, and prevent duplicate side effects.
9. **Observable without leaking data:** diagnostics may record stage and safe error categories, never tokens, raw arguments, email content, or personal account data.
10. **Real integration proof:** automated tests are necessary but insufficient. Gmail search must be verified end-to-end against a connected test account before this replacement is considered ready.

## Implementation sequence

- **Phase A — contract and SDK verification:** inspect the current dependency version and official Composio docs; write down the minimal supported lifecycle and failure semantics.
- **Phase B — isolated execution core:** implement a small execution adapter with typed inputs/outputs and no dependency on legacy execution modules.
- **Phase C — discovery-to-execution contract:** ensure the discovered action schema is the same schema used to validate and execute.
- **Phase D — policy and identity:** connect the new core to verified Clerk identity, owner allowlist, connection checks and approval rules.
- **Phase E — chat integration:** replace the legacy tool wiring only after the new core is independently tested.
- **Phase F — verification:** unit, integration, security and production-like Gmail tests; document exact evidence and remaining gaps.

## Identity migration

Composio sessions and connections must use the exact verified Clerk user ID, without the former `zorqen_` prefix. Existing Composio connections created under the prefixed IDs will not be reassigned automatically; affected users must reconnect their apps after this identity change is deployed. Do not claim an existing connection is available under the new ID until verified.

## Migration and retirement rule

Do not delete or disable the current production execution path in `main` as part of the initial scaffold. Once the new path passes the acceptance criteria, prepare a separate, reviewable migration that removes the old execution modules and their obsolete state/continuation machinery. The old path must not remain as an automatic fallback that masks failures.

## Acceptance criteria

- Gmail search returns real sender, subject and date from a connected account.
- A schema mismatch is caught with a precise safe diagnostic and never becomes a false success.
- A disconnected account is reported as disconnected without attempting execution.
- User identity cannot be supplied or overridden by the model or client.
- No write runs without the required authorization/approval.
- No duplicate side effect occurs on retry or continuation.
- The user-facing answer contains only the result or a concise actionable failure.
- The replacement passes CI and an explicitly recorded live Gmail test.

## Working rule

This branch is a clean-room rebuild, not a patch series. If a design choice depends on the current implementation, justify it against the SDK contract and requirements above before carrying it forward.

## Phase A — verified Composio 0.36.0 contract

The repository pins `@composio/core` to `0.36.0`. The matching official TypeScript reference documents these session methods:

- `session.execute(toolSlug, arguments?, options?, requestOptions?)` executes a tool in the session.
- `session.executeMeta(metaToolSlug, arguments?, options?, requestOptions?)` is the typed route for `COMPOSIO_*` meta-tools.
- Both return a session result envelope. `resultType` is the generic outcome signal; do not infer success from `error` being empty or from a tool payload's `successful` property.
- `ComposioToolInputRequiredError` carries `inputRequests` and opaque `requestState`. The action has not executed. Keep the state server-side, ask the user for the requested information/approval, then resume the same call with the original state and `inputResponses`. Do not blindly retry.
- A `blocked` result is not a completed action. A `failed` result is not success. Only `completed` is a successful session-level outcome; the tool-specific payload must still be checked for its own failure or missing-result signals.

### Chosen workflow: standard discovery session

Zorqen supports multiple apps and user requests that are not known in advance, so use the standard session with runtime discovery—not the fixed `DIRECT_TOOLS` preset and not legacy direct execution.

1. Create/reuse a session using the exact verified Clerk user ID and server-owned toolkit policy.
2. Discover the request with `session.executeMeta("COMPOSIO_SEARCH_TOOLS", { queries: [{ use_case }], session: { generate_id: true }, search_strategy: "auto" })`.
3. Keep the returned workflow `session_id` bound to the same authenticated user and the discovery result. Use the returned action slug and complete input schema as one indivisible contract.
4. If discovery did not include the complete input schema, retrieve it with `COMPOSIO_GET_TOOL_SCHEMAS` in the same workflow. Never substitute a schema from a different slug, toolkit, user, or old registry entry.
5. Confirm the relevant toolkit connection for this user before execution.
6. After Zorqen's server-side policy and argument checks, execute the discovered app action through `session.executeMeta("COMPOSIO_MULTI_EXECUTE_TOOL", ...)`. The meta-tool payload uses a `tools` array; each item contains `tool_slug` and `arguments`. Include the discovery workflow's `session_id`. Do not call `composio.tools.execute()` or a provider's direct execution helper for this session workflow.
7. Check the session envelope's `resultType`, then validate the multi-execute payload and project only the expected app result.

### Important distinction

The standard session does **not** expose every app action as a direct `session.tools()` entry. It exposes meta-tools; app actions are discovered at runtime and run through `COMPOSIO_MULTI_EXECUTE_TOOL`. The `DIRECT_TOOLS` preset is a different mode for a fixed toolset. Do not mix its direct app-tool execution route with the standard discovery route.

### Phase A implementation guardrails

- Preserve the exact provider input schema. Do not normalize away JSON Schema keywords or validate it with a hand-written partial validator.
- Do not trust a model-supplied workflow ID, user ID, toolkit, connected-account ID, or action scope. Bind workflow state to the server-authenticated owner.
- Treat an input-required exception as pending—not failed, not completed, and not safe to retry as a new action.
- For uncertain write outcomes, never automatically retry. Tell the user the outcome could not be confirmed and advise checking the connected app.
- Use Composio's session-level `resultType` for generic success/failure and separately inspect the meta-tool's own payload. These are different layers.

### Official references checked

- Composio TypeScript SDK reference, version 0.36.0: https://docs.composio.dev/reference/sdk-reference/typescript/session
- Composio sessions reference, version 0.36.0: https://docs.composio.dev/reference/sdk-reference/typescript/sessions
- Execute session tools and input-required continuation: https://docs.composio.dev/docs/sessions/executing-tools
- Sessions vs direct execution: https://docs.composio.dev/docs/sessions-vs-direct-execution
- Search Tools input and workflow session: https://docs.composio.dev/toolkits/meta-tools/search_tools
- Multi Execute Tool payload: https://docs.composio.dev/toolkits/meta-tools/multi_execute_tool

This is the verified SDK workflow for the rebuild. It is not yet an implementation or a live Gmail verification.

## Implementation status (branch `rebuild/execution-from-scratch`)

The standard-session execution core is wired into Chat through `src/execution-tools.ts` and `src/execution-core/session-adapter.ts`.

- One exact execution path: `COMPOSIO_MULTI_EXECUTE_TOOL` through the user-scoped standard session. No direct `tools.execute()` fallback.
- Dynamic discovery and exact schema retrieval stay bound to the authenticated Clerk user ID.
- Multi-account: sessions use `multiAccount: { enable: true, requireExplicitSelection: true }`. `listAppAccounts` returns opaque server-issued `accountRef` values. The server validates the reference against the user's active accounts and passes the provider account ID only in `tools[].account`. Several accounts without a selection fail with `account_required`; a changed account needs fresh approval.
- Write approvals: `needsApproval` stores a durable, user-bound, single-use proof in the owning Agent's storage. The proof binds the exact action, canonical arguments, account reference and (for plans) dependency order. Changed input, another user, replay or expiry is refused before any provider call.
- Continuations: read and write continuations keep the opaque `requestState`, original arguments, schema, workflow, session and chosen account server-side. Continuation is single-use and replay-protected. A write continuation stays approved only when the original call was approved.
- Multi-action plans: `runAppActions` validates every action before execution, runs independent steps of the same workflow in one multi-execute call, runs dependent steps after their dependency completes, skips dependents of a failed step, reports partial outcomes honestly and stops on cancellation.
- Automations: `scheduleAppWorkflow` stores a validated action plan privately in the account Agent. One-time writes require the user's approval at schedule time; recurring schedules are read-only. Each trigger reuses the shared execution engine, prevents duplicate one-time runs and records sanitized history.
- History: sanitized action, app, status, approval status, timestamps, safe failure code and opaque account reference. No raw arguments, email content, credentials, provider account IDs or `requestState`.
- Live Gmail verification is still required with a connected test account. Mocked unit tests do not prove live provider execution.
