// Client side of the Gallery Worker's batched folder operations
// (rename-prefix, delete-project), shared by the Manage Images page and tests.
//
// The page sends batched: true and repeats while the Worker answers
// done: false (rename also returns `next`, sent back as startAfter). An older
// Worker ignores both fields and never sends done: false, so its single
// response is the whole operation. Counts are totalled over every batch so a
// partial result (name conflicts, failures, an interruption) is reported.

export const MAX_BATCH_ROUNDS = 500;
const COUNT_FIELDS = ["moved", "deleted", "collisions", "failed", "missing", "skipped"];

/**
 * @param {(url: string, init: RequestInit) => Promise<Response>} fetchFn
 * @param {string} url
 * @param {Record<string, unknown>} body
 */
export async function postBatched(fetchFn, url, body, maxRounds = MAX_BATCH_ROUNDS) {
  const t = { ok: true, complete: false, error: null, rounds: 0, moved: 0, deleted: 0, collisions: 0, failed: 0, missing: 0, skipped: 0 };
  let next;
  for (let round = 0; round < maxRounds; round++) {
    t.rounds = round + 1;
    let res;
    try {
      res = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ ...body, batched: true, ...(next ? { startAfter: next } : {}) }),
      });
    } catch {
      return { ...t, ok: false, error: "Network error" };
    }
    const data = await res.json().catch(() => ({}));
    for (const k of COUNT_FIELDS) if (typeof data[k] === "number") t[k] += data[k];
    if (!res.ok) {
      return { ...t, ok: false, error: typeof data.error === "string" ? data.error : `HTTP ${res.status}` };
    }
    if (data.ok === false) t.ok = false;
    if (data.done !== false) return { ...t, complete: true };
    next = typeof data.next === "string" ? data.next : undefined;
  }
  return { ...t, ok: false, error: "Stopped after too many batches; run it again to continue." };
}

/** One-line, human-readable summary of a batched result. */
export function describeBatch(verb, t) {
  const parts = [];
  if (verb === "rename") parts.push(`${t.moved} file(s) moved`);
  if (verb === "delete") parts.push(`${t.deleted} file(s) deleted`);
  if (t.collisions) parts.push(`${t.collisions} name conflict(s) left in place (nothing was overwritten)`);
  if (t.failed) parts.push(`${t.failed} file(s) failed`);
  if (t.skipped) parts.push(`${t.skipped} non-image file(s) left in the old folder`);
  if (!t.complete) parts.push(`stopped early${t.error ? ` (${t.error})` : ""}; run it again to continue`);
  return parts.join("; ") + ".";
}
