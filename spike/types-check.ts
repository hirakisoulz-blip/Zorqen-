// Type-only check for the Stage 0 spike: AI SDK v6 tools from the Composio
// Vercel provider can be wrapped with `needsApproval` without losing the type.
import type { ToolSet } from "ai";

export function withApproval(tools: ToolSet): ToolSet {
  return Object.fromEntries(
    Object.entries(tools).map(([name, item]) => [
      name,
      { ...item, needsApproval: async () => true }
    ])
  ) as ToolSet;
}

export function allowlistOnly<T extends ToolSet>(
  tools: T,
  allow: readonly string[]
): ToolSet {
  return Object.fromEntries(
    Object.entries(tools).filter(([name]) =>
      allow.some(
        (slug) => name === slug || name.startsWith(`${slug.toUpperCase()}_`)
      )
    )
  );
}
