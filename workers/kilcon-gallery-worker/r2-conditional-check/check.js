// R2 conditional-write checks for the Gallery Worker's write-once admin
// mutations (src/gallery-mutations.js). Uses the exact condition builders the
// Worker uses, so a pass means the R2 binding enforces what the Worker relies on:
//   - create-only (If-None-Match: *) refuses any existing key, live or tombstone;
//   - etagMatches(live etag) tombstones only that live version;
//   - both are evaluated when the write commits, even when its body is still
//     streaming while another caller changes the key.
// The Worker no longer relies on upload times. They are recorded only as
// evidence (precision and collisions); a pass does not depend on them.
//
// Runs in two places:
//   - locally against Miniflare R2 (test/r2-conditional.test.mjs);
//   - by the owner against real R2, in a dedicated EMPTY test bucket, through
//     worker.js + wrangler.toml in this folder (see README.md).
//
// Safety: refuses to run unless the bucket's whole inventory fits in one list
// page and every key is under CHECK_ROOT (a production bucket is never empty),
// writes only under a fresh CHECK_ROOT/<run-id>/ prefix, and deletes only that
// prefix when done.

import { createOnly, liveVersionCondition, tombstone } from "../src/gallery-mutations.js";

export const CHECK_ROOT = "r2-conditional-check/";
// Milliseconds a held body stays open while a competing write runs.
const HOLD_MS = 2000;

const bytes = (s) => new TextEncoder().encode(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Refuses any bucket that holds objects outside CHECK_ROOT. A truncated first
 * page is refused outright: a foreign key could be on a later page, and a
 * dedicated test bucket never holds 1,000 objects.
 */
export async function assertIsolatedBucket(bucket) {
  const res = await bucket.list({ limit: 1000 });
  const objects = res.objects || [];
  if (res.truncated || objects.some((o) => !o.key.startsWith(CHECK_ROOT))) {
    throw new Error("refusing to run: the bucket is not an empty dedicated test bucket (objects outside " +
      CHECK_ROOT + " or more than one list page)");
  }
}

/**
 * A request body that sends its first byte, then waits for release().
 * Needs FixedLengthStream (workerd, wrangler dev --remote). Elsewhere (the
 * local Node proxy) the body cannot be held; the check still runs, and its
 * detail says the body was not held.
 */
function heldBody(data) {
  let release;
  const gate = new Promise((r) => (release = r));
  if (typeof FixedLengthStream !== "function") return { body: data, release: () => release(), held: false };
  const fixed = new FixedLengthStream(data.length);
  const w = fixed.writable.getWriter();
  (async () => {
    await w.write(data.slice(0, 1));
    await gate;
    await w.write(data.slice(1));
    await w.close();
  })().catch(() => {});
  return { body: fixed.readable, release: () => release(), held: true };
}

/**
 * Starts `slow` (a put whose body is held), runs `fast` while it is held, then
 * finishes the body. Returns both results. If `fast` cannot finish while the
 * body is held (R2 serializing the key), the body is released after HOLD_MS so
 * the check cannot deadlock; `fastWaited` records it.
 */
async function interleave(data, slow, fast) {
  const h = heldBody(data);
  const slowP = slow(h.body);
  await sleep(h.held ? 250 : 0);
  const fastP = fast();
  const first = await Promise.race([fastP.then(() => "fast"), sleep(HOLD_MS).then(() => "timeout")]);
  h.release();
  const [slowR, fastR] = await Promise.all([slowP, fastP]);
  return { held: h.held, fastWaited: first === "timeout", slowR, fastR };
}

export async function runConditionalChecks(bucket, runId = crypto.randomUUID()) {
  await assertIsolatedBucket(bucket);
  const base = `${CHECK_ROOT}${runId}/`;
  const results = [];
  const versions = [];
  const check = (name, pass, detail = "") => results.push({ name, pass: !!pass, detail });
  const info = (name, detail) => results.push({ name: `info: ${name}`, pass: true, detail });
  const k = (n) => base + n;
  const note = (label, o) => o && versions.push({ label, key: o.key, size: o.size, etag: o.etag,
    version: o.version ?? null, uploaded: new Date(o.uploaded).toISOString() });
  const text = async (key) => { const o = await bucket.get(key); return o ? o.text() : null; };
  let cleanup = null;

  try {
    // 1. Create-only: absent -> stored; live or tombstone -> refused.
    const a1 = await bucket.put(k("create"), bytes("v1"), { onlyIf: createOnly() });
    note("create v1", a1);
    check("create-only stores when the key is absent", a1 !== null);
    const a2 = await bucket.put(k("create"), bytes("v2"), { onlyIf: createOnly() });
    check("create-only refuses (returns null) when a live object exists", a2 === null);
    const a3 = await bucket.put(k("create"), bytes("v1"), { onlyIf: createOnly() });
    check("create-only refuses identical bytes too", a3 === null);
    check("refused creates left the original bytes", (await text(k("create"))) === "v1");

    // 2. Tombstone exactly the live version (etagMatches).
    const live = await bucket.head(k("create"));
    note("head v1", live);
    const other = await bucket.put(k("other"), bytes("different"), { onlyIf: createOnly() });
    note("create other", other);
    const wrong = await bucket.put(k("create"), new Uint8Array(0), { onlyIf: liveVersionCondition(other) });
    check("a tombstone conditioned on a different live etag is refused", wrong === null);
    const t = await tombstone(bucket, k("create"), live);
    note("tombstone", t);
    check("tombstone over the live version it read succeeds", t !== null);
    const th = await bucket.head(k("create"));
    check("the tombstone is a 0-byte object", th && th.size === 0, `size ${th?.size}`);
    const t2 = await tombstone(bucket, k("create"), live);
    check("a stale second tombstone of the same version is refused", t2 === null);
    const reuse = await bucket.put(k("create"), bytes("v1"), { onlyIf: createOnly() });
    check("create-only refuses a tombstoned (retired) name, even with the original bytes", reuse === null);
    check("the tombstone is unchanged", (await bucket.head(k("create")))?.size === 0);

    // 3. etagMatches refuses when the key is absent.
    await bucket.delete(k("create"));
    const onAbsent = await bucket.put(k("create"), bytes("x"), { onlyIf: liveVersionCondition(live) });
    check("an etag-conditioned write is refused when the key is absent", onAbsent === null);
    check("nothing was created by the refused write", (await bucket.head(k("create"))) === null);

    // 4. Concurrency: exactly one winner.
    const creates = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      bucket.put(k("race-create"), bytes(`w${i}`), { onlyIf: createOnly() })));
    const won = creates.filter(Boolean);
    check("8 concurrent create-only writes: exactly one stored", won.length === 1, `${won.length} stored`);
    check("the stored bytes are the winner's", won.length === 1 && (await text(k("race-create"))) === `w${creates.indexOf(won[0])}`);
    const rv = await bucket.head(k("race-create"));
    note("race-create winner", rv);
    const tombs = await Promise.all(Array.from({ length: 8 }, () => tombstone(bucket, k("race-create"), rv)));
    check("8 concurrent tombstones of one version: exactly one stored", tombs.filter(Boolean).length === 1,
      `${tombs.filter(Boolean).length} stored`);

    // 5. Commit-time evaluation with a body still streaming.
    //   a) create-only: another caller creates the key while the body is held.
    const ca = await interleave(bytes("held-create-body"),
      (body) => bucket.put(k("held-create"), body, { onlyIf: createOnly() }),
      () => bucket.put(k("held-create"), bytes("competitor"), { onlyIf: createOnly() }));
    const caFinal = await text(k("held-create"));
    const caOne = !!ca.slowR !== !!ca.fastR;
    check("held create-only vs a competing create: exactly one stored and its bytes survive",
      caOne && caFinal === (ca.fastR ? "competitor" : "held-create-body"),
      `held=${ca.held} competitorWaited=${ca.fastWaited} heldStored=${!!ca.slowR} competitorStored=${!!ca.fastR} final=${caFinal}`);
    //   b) etagMatches: the version is tombstoned while a write conditioned on
    //      it is still streaming (the condition every removal uses).
    const hb = await bucket.put(k("held-etag"), bytes("live-version"), { onlyIf: createOnly() });
    note("held-etag v1", hb);
    const eb = await interleave(bytes("stale-conditioned-body"),
      (body) => bucket.put(k("held-etag"), body, { onlyIf: liveVersionCondition(hb) }),
      () => tombstone(bucket, k("held-etag"), hb));
    const ebFinal = await bucket.head(k("held-etag"));
    const ebOne = !!eb.slowR !== !!eb.fastR;
    check("held etag-conditioned write vs a competing tombstone: exactly one stored and its result survives",
      ebOne && (eb.fastR ? ebFinal?.size === 0 : ebFinal?.size === 22),
      `held=${eb.held} competitorWaited=${eb.fastWaited} heldStored=${!!eb.slowR} tombstoneStored=${!!eb.fastR} finalSize=${ebFinal?.size}`);
    if (ca.held && eb.held) {
      // Either answer is safe (the checks above passed); this records whether
      // R2 let the competing write commit first or made it wait.
      info("competing writes while bodies were held", ca.fastWaited || eb.fastWaited
        ? `R2 made a competing write wait (createWaited=${ca.fastWaited} tombstoneWaited=${eb.fastWaited})`
        : "both competing writes committed while the held bodies were open");
    } else {
      info("held bodies", "not held: FixedLengthStream unavailable here; run under wrangler dev --remote for the real check");
    }

    // 6. Evidence only: upload-time precision and collisions (not relied on).
    const quick = [];
    for (let i = 0; i < 5; i++) quick.push(await bucket.put(k(`time-${i}`), bytes(`t${i}`), { onlyIf: createOnly() }));
    quick.forEach((o, i) => note(`time-${i}`, o));
    const ms = quick.map((o) => new Date(o.uploaded).getTime());
    info("upload times of 5 back-to-back writes", `${ms.join(",")}; distinct=${new Set(ms).size}; ` +
      `sub-second precision=${ms.some((m) => m % 1000 !== 0)}; versions distinct=${new Set(quick.map((o) => o.version)).size}`);
    const empty = await bucket.head(k("race-create"));
    info("tombstone etag (shared by every tombstone; never used as a version identity)", empty?.etag);
  } catch (err) {
    check("no unexpected error", false, String(err?.message || err).slice(0, 300));
  } finally {
    // Remove only this run's objects, then confirm.
    try {
      let cursor;
      do {
        const res = await bucket.list({ prefix: base, cursor });
        const keys = (res.objects || []).map((o) => o.key);
        if (keys.length) await bucket.delete(keys);
        cursor = res.truncated ? res.cursor : undefined;
      } while (cursor);
      const left = await bucket.list({ prefix: base, limit: 10 });
      cleanup = { objectsLeft: (left.objects || []).length };
    } catch (err) {
      cleanup = { error: String(err?.message || err).slice(0, 300) };
    }
  }
  if (!cleanup || cleanup.error || cleanup.objectsLeft) check("cleanup removed every object of this run", false, JSON.stringify(cleanup));
  return { runId, pass: results.every((r) => r.pass), results, versions, cleanup };
}
