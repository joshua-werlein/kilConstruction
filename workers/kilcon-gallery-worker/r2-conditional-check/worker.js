// Throwaway verification Worker. Never deployed: run only with
// `wrangler dev --remote` (README.md). POST /run executes the checks in the
// dedicated test bucket bound as CHECK_BUCKET and returns JSON.
import { runConditionalChecks } from "./check.js";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/run") return new Response("Not found", { status: 404 });
    if (!env.CHECK_BUCKET) return Response.json({ error: "CHECK_BUCKET binding missing" }, { status: 500 });
    try {
      const out = await runConditionalChecks(env.CHECK_BUCKET);
      return Response.json(out, { status: out.pass ? 200 : 409 });
    } catch (err) {
      return Response.json({ error: String(err?.message || err) }, { status: 500 });
    }
  },
};
