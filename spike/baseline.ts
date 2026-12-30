// Bundle-size baseline for the Stage 0 spike. No Composio imports.
export default {
  async fetch(): Promise<Response> {
    return Response.json({ ok: true });
  }
};
