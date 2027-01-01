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
