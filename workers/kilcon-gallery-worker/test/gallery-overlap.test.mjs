// Regression tests for the 2026-12-07 independent re-review (Sol, NO-GO):
// the FIFO lock is instance-local. Cloudflare documents that a Durable Object
// "may be replaced in the event of a network partition or a software update"
// and that the old instance's in-flight requests "are allowed to finish if they
// do not access a Durable Object's storage". R2 calls are not Durable Object
// storage, so an old instance can still be mid-rename while the replacement
// instance accepts a newer upload of the same key.
//
// Each test runs two real GalleryMutationLock instances (OLD = the instance
// being replaced, NEW = its replacement) over one bucket, each with its own
// FIFO chain, exactly as during a replacement. The old instance's operation is
// stopped at an exact R2 call, the replacement instance completes a write, and
// then the old operation resumes. Safety must come from R2 conditional writes,
// not from the lock.
//
// Since the 2026-12-08 review (H1: opposite renames over identical copies
// removed both; H2: upload time is not a unique version identity) admin keys
// are write-once: uploads and copies only create, removal tombstones the one
// live version by etag, and nothing writes over a tombstone. The regressions
// below run with distinct and with identical upload times.
import { test } from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import { GalleryMutationLock, moveObject, liveVersionCondition, tombstone, FOLDER_OBJECT_LIMIT } from "../src/gallery-mutations.js";
import { memoryBucket } from "./memoryBucket.mjs";
import { doStorage } from "./doStorageFixture.mjs";
import { JPEG, JPEG_EXIF } from "./imageFixtures.mjs";

const SITE = "https://kilcon.work";
const ADMIN_SECRET = "test-admin-secret";
const OLD = JPEG;
const NEW = JPEG_EXIF;

const same = (a, b) => !!a && !!b && Buffer.from(a).equals(Buffer.from(b));
const ctx = () => ({ waitUntil() {}, passThroughOnException() {} });

/** Two lock instances (old and its replacement) sharing one bucket. */
function overlap(opts) {
  const mem = memoryBucket(opts);
  const ns = (instance) => ({ idFromName: (name) => ({ name }), get: () => instance });
  const base = {
    GALLERY_BUCKET: mem.bucket,
    ADMIN_SECRET,
    SESSION_VERSION: "3",
    BUCKET_BASE_URL: "https://images.kilcon.work",
    FB_INTEGRATION_ENABLED: "false",
    READ_LIMITER: { limit: async () => ({ success: true }) },
    WRITE_LIMITER: { limit: async () => ({ success: true }) },
  };
  // One Durable Object: both instances use the same durable storage.
  const storage = doStorage();
  const oldCtx = storage.ctx();
  const oldLock = new GalleryMutationLock(oldCtx, { GALLERY_BUCKET: mem.bucket });
  const newLock = new GalleryMutationLock(storage.ctx(), { GALLERY_BUCKET: mem.bucket });
  return {
    mem,
    storage,
    oldCtx,
    oldEnv: { ...base, GALLERY_LOCK: ns(oldLock) },
    newEnv: { ...base, GALLERY_LOCK: ns(newLock) },
  };
}

async function adminCookie() {
  const now = Math.floor(Date.now() / 1000);
  const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const payloadB64 = b64u(new TextEncoder().encode(JSON.stringify({ iat: now, exp: now + 600, ver: "3" })));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(ADMIN_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64)));
  return `admin_auth=${payloadB64}.${b64u(sig)}`;
}

async function post(env, path, body) {
  const headers = { Cookie: await adminCookie() };
  let payload = body;
  if (!(body instanceof FormData)) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const res = await worker.fetch(new Request(`${SITE}/api/gallery-api/${path}`, { method: "POST", headers, body: payload }), env, ctx());
  return { status: res.status, body: await res.json() };
}
const upload = (env, key, bytes) => {
  const form = new FormData();
  form.append(key, new File([bytes], key.split("/").pop(), { type: "image/jpeg" }));
  return post(env, "upload", form);
};
const renamePrefix = (env) => post(env, "rename-prefix", { oldPrefix: "Projects/A/", newPrefix: "Projects/B/", batched: true });
const rename = (env) => post(env, "rename", { oldKey: "Projects/A/x.jpg", newKey: "Projects/B/x.jpg" });

const renamePrefixBack = (env) => post(env, "rename-prefix", { oldPrefix: "Projects/B/", newPrefix: "Projects/A/", batched: true });
const renameBack = (env) => post(env, "rename", { oldKey: "Projects/B/x.jpg", newKey: "Projects/A/x.jpg" });
const reasons = (r) => (r.body.rejected || []).map((x) => x.reason);
const UNLIMITED = { take: async () => true, giveBack() {} };
const TIMES = [["distinct upload times", { sameTime: false }], ["identical upload times", { sameTime: true }]];

// ---------------------------------------------------------------------------
// H1 (2026-12-08): opposite renames over identical copies
// ---------------------------------------------------------------------------

for (const [timing, opts] of TIMES) {
  test(`H1 review repro, ${timing}: opposite moves of identical copies are both refused and both copies stay`, async () => {
    const { mem, oldEnv, newEnv } = overlap(opts);
    await mem.seed("Projects/A/x.jpg", OLD);
    await mem.seed("Projects/B/x.jpg", OLD);
    const oldLock = oldEnv.GALLERY_LOCK.get();
    const newLock = newEnv.GALLERY_LOCK.get();
    // The review paused the old move at its source tombstone; it no longer
    // gets that far, so stop it after its destination HEAD instead.
    const gate = mem.pause("head", "Projects/B/x.jpg");
    const forward = oldLock.move("Projects/A/x.jpg", "Projects/B/x.jpg");
    await gate.reached;
    const reverse = await newLock.move("Projects/B/x.jpg", "Projects/A/x.jpg");
    gate.release();
    assert.deepEqual([await forward, reverse], ["collision", "collision"]);
    assert.deepEqual(mem.live("Projects/"), ["Projects/A/x.jpg", "Projects/B/x.jpg"]);
    assert.deepEqual(mem.deletes(), []);
  });

  test(`H1 exact review interleaving, ${timing}: old move paused at its source tombstone, reverse move completes`, async () => {
    const { mem, oldEnv, newEnv } = overlap(opts);
    await mem.seed("Projects/A/x.jpg", OLD);
    await mem.seed("Projects/B/x.jpg", OLD);
    const gate = mem.pause("put", "Projects/A/x.jpg");
    const forward = oldEnv.GALLERY_LOCK.get().move("Projects/A/x.jpg", "Projects/B/x.jpg");
    // 51b443bf reached this PUT; the write-once rule refuses earlier.
    await Promise.race([gate.reached, forward]);
    const reverse = await newEnv.GALLERY_LOCK.get().move("Projects/B/x.jpg", "Projects/A/x.jpg");
    gate.release();
    const live = mem.live("Projects/");
    assert.deepEqual({ forward: await forward, reverse, live: mem.live("Projects/") },
      { forward: "collision", reverse: "collision", live: ["Projects/A/x.jpg", "Projects/B/x.jpg"] }, String(live));
  });

  for (const [label, fwd, back] of [["rename-prefix", renamePrefix, renamePrefixBack], ["single rename", rename, renameBack]]) {
    test(`H1 (${label}, ${timing}): opposite renames through the routes refuse an identical destination`, async () => {
      const { mem, oldEnv, newEnv } = overlap(opts);
      await mem.seed("Projects/A/x.jpg", OLD);
      await mem.seed("Projects/B/x.jpg", OLD);
      const gate = mem.pause("head", "Projects/B/x.jpg");
      const stale = fwd(oldEnv);
      await gate.reached;
      const r2 = await back(newEnv);
      gate.release();
      const r1 = await stale;
      for (const r of [r1, r2]) {
        assert.equal(r.body.ok, false);
        if (label === "single rename") assert.equal(r.status, 409);
        else assert.equal(r.body.collisions, 1);
      }
      assert.deepEqual(mem.live("Projects/"), ["Projects/A/x.jpg", "Projects/B/x.jpg"]);
    });
  }

  test(`H1 (${timing}): the reverse rename arriving after the old move's copy is refused; one copy survives`, async () => {
    const { mem, oldEnv, newEnv } = overlap(opts);
    await mem.seed("Projects/A/x.jpg", OLD);
    const gate = mem.pause("put", "Projects/A/x.jpg"); // old move: copy done, source tombstone pending
    const stale = rename(oldEnv);
    await gate.reached;
    assert.equal((await renameBack(newEnv)).status, 409, "the source is still live, so B -> A is a collision");
    gate.release();
    assert.equal((await stale).status, 200);
    assert.deepEqual(mem.live("Projects/"), ["Projects/B/x.jpg"]);
    assert.ok(same(mem.liveBytes("Projects/B/x.jpg"), OLD));
  });

  test(`H1 (${timing}): a third rename of the copy while the old move is paused keeps the photo`, async () => {
    const { mem, oldEnv, newEnv } = overlap(opts);
    await mem.seed("Projects/A/x.jpg", OLD);
    const gate = mem.pause("put", "Projects/A/x.jpg");
    const stale = rename(oldEnv);
    await gate.reached;
    assert.equal((await post(newEnv, "rename", { oldKey: "Projects/B/x.jpg", newKey: "Projects/C/x.jpg" })).status, 200);
    gate.release();
    assert.equal((await stale).status, 200);
    assert.deepEqual(mem.live("Projects/"), ["Projects/C/x.jpg"]);
  });
}

// ---------------------------------------------------------------------------
// Sol's 2026-12-07 scenario: the replacement instance writes the source while
// an old rename is mid-move. Uploads only create, so it cannot replace the
// source: it is refused and the old rename completes without loss.
// ---------------------------------------------------------------------------

for (const [timing, opts] of TIMES) {
  for (const [label, run] of [["rename-prefix", renamePrefix], ["single rename", rename]]) {
    test(`overlap (${label}, ${timing}): an upload of the source during the old instance's move is refused; the photo survives`, async () => {
      const { mem, oldEnv, newEnv } = overlap(opts);
      await mem.seed("Projects/A/x.jpg", OLD);
      const gate = mem.pause("put", "Projects/A/x.jpg");
      const stale = run(oldEnv);
      await gate.reached;
      assert.ok(same(mem.liveBytes("Projects/B/x.jpg"), OLD), "old instance already copied the source");
      const fresh = await upload(newEnv, "Projects/A/x.jpg", NEW);
      assert.equal(fresh.status, 409);
      assert.deepEqual(reasons(fresh), ["exists"]);
      gate.release();
      const r = await stale;
      assert.equal(r.status, 200);
      assert.deepEqual(mem.live("Projects/"), ["Projects/B/x.jpg"]);
      assert.ok(same(mem.liveBytes("Projects/B/x.jpg"), OLD));
      assert.deepEqual(mem.deletes(), [], "no R2 DELETE was sent");
    });
  }

  for (const [label, method, key] of [
    ["after reading the source version (HEAD)", "head", "Projects/B/x.jpg"],
    ["before reading the source body (GET)", "get", "Projects/A/x.jpg"],
    ["before writing the copy (PUT dst)", "put", "Projects/B/x.jpg"],
  ]) {
    test(`overlap (${timing}): the replacement deletes the source while the old rename is stopped ${label}`, async () => {
      const { mem, oldEnv, newEnv } = overlap(opts);
      await mem.seed("Projects/A/x.jpg", OLD);
      const gate = mem.pause(method, key);
      const stale = renamePrefix(oldEnv);
      await gate.reached;
      assert.equal((await post(newEnv, "delete", { key: "Projects/A/x.jpg" })).status, 200);
      assert.equal((await upload(newEnv, "Projects/A/x.jpg", NEW)).status, 409, "the deleted name is retired");
      gate.release();
      await stale;
      // Either the old rename copied before the delete (photo at B) or it
      // found no live source; it never resurrects or overwrites anything.
      const live = mem.live("Projects/");
      assert.ok(live.length === 0 || (live.length === 1 && live[0] === "Projects/B/x.jpg"), live.join());
      if (live.length) assert.ok(same(mem.liveBytes("Projects/B/x.jpg"), OLD));
      assert.equal(mem.liveBytes("Projects/A/x.jpg"), null);
    });
  }

  test(`overlap (${timing}): the replacement creates the destination before the old rename writes its copy; both kept`, async () => {
    const { mem, oldEnv, newEnv } = overlap(opts);
    await mem.seed("Projects/A/x.jpg", OLD);
    const gate = mem.pause("put", "Projects/B/x.jpg");
    const stale = renamePrefix(oldEnv);
    await gate.reached;
    assert.equal((await upload(newEnv, "Projects/B/x.jpg", NEW)).status, 200);
    gate.release();
    const r = await stale;
    assert.deepEqual([r.body.ok, r.body.collisions], [false, 1]);
    assert.ok(same(mem.liveBytes("Projects/B/x.jpg"), NEW), "create-only copy did not overwrite the newer destination");
    assert.ok(same(mem.liveBytes("Projects/A/x.jpg"), OLD), "source kept because nothing was copied");
  });

  test(`H2 (${timing}): a stale delete cannot remove an identical re-upload, because the re-upload is refused`, async () => {
    const { mem, oldEnv, newEnv } = overlap(opts);
    await mem.seed("Projects/A/x.jpg", OLD);
    const gate = mem.pause("put", "Projects/A/x.jpg");
    const stale = post(oldEnv, "delete", { key: "Projects/A/x.jpg" });
    await gate.reached;
    assert.equal((await post(newEnv, "delete", { key: "Projects/A/x.jpg" })).status, 200);
    const again = await upload(newEnv, "Projects/A/x.jpg", OLD); // identical bytes, identical etag
    assert.deepEqual([again.status, reasons(again)], [409, ["retired"]]);
    gate.release();
    assert.equal((await stale).status, 200, "the stale tombstone is refused and reported as already removed");
    assert.deepEqual(mem.keys("Projects/"), ["Projects/A/x.jpg"]);
    assert.equal(mem.liveBytes("Projects/A/x.jpg"), null);
  });

  test(`H2 (${timing}): a stale delete cannot remove a different upload either`, async () => {
    const { mem, oldEnv, newEnv } = overlap(opts);
    await mem.seed("Projects/A/x.jpg", OLD);
    const gate = mem.pause("put", "Projects/A/x.jpg");
    const stale = post(oldEnv, "delete", { key: "Projects/A/x.jpg" });
    await gate.reached;
    assert.deepEqual(reasons(await upload(newEnv, "Projects/A/x.jpg", NEW)), ["exists"]);
    gate.release();
    assert.equal((await stale).status, 200);
    assert.equal(mem.liveBytes("Projects/A/x.jpg"), null, "the delete removed exactly the version it read");
  });

  test(`H2 (${timing}): a stale upload never overwrites; the first create wins`, async () => {
    const { mem, oldEnv, newEnv } = overlap(opts);
    const gate = mem.pause("put", "Projects/A/n.jpg");
    const stale = upload(oldEnv, "Projects/A/n.jpg", OLD);
    await gate.reached;
    assert.equal((await upload(newEnv, "Projects/A/n.jpg", NEW)).status, 200);
    gate.release();
    const r = await stale;
    assert.deepEqual([r.status, reasons(r)], [409, ["exists"]]);
    assert.ok(same(mem.liveBytes("Projects/A/n.jpg"), NEW));
  });

  test(`H2 (${timing}): a stale upload of a deleted name cannot bring it back`, async () => {
    const { mem, oldEnv, newEnv } = overlap(opts);
    const gate = mem.pause("put", "Projects/A/n.jpg");
    const stale = upload(oldEnv, "Projects/A/n.jpg", OLD); // HEAD saw an absent key
    await gate.reached;
    assert.equal((await upload(newEnv, "Projects/A/n.jpg", NEW)).status, 200);
    assert.equal((await post(newEnv, "delete", { key: "Projects/A/n.jpg" })).status, 200);
    gate.release();
    const r = await stale;
    assert.deepEqual([r.status, reasons(r)], [409, ["retired"]]);
    assert.equal(mem.liveBytes("Projects/A/n.jpg"), null);
  });

  test(`H2 (${timing}): a stale delete-project batch only tombstones the versions it listed`, async () => {
    const { mem, oldEnv, newEnv } = overlap(opts);
    for (const n of ["a", "b", "c"]) await mem.seed(`Projects/A/${n}.jpg`, OLD);
    const gate = mem.pause("put", "Projects/A/b.jpg");
    const stale = post(oldEnv, "delete-project", { prefix: "Projects/A/", batched: true });
    await gate.reached;
    // The replacement moves c away and tries to replace b; b is refused.
    assert.equal((await upload(newEnv, "Projects/A/b.jpg", NEW)).status, 409);
    assert.equal((await post(newEnv, "rename", { oldKey: "Projects/A/c.jpg", newKey: "Projects/K/c.jpg" })).status, 200);
    gate.release();
    const r = await stale;
    assert.deepEqual([r.status, r.body.deleted, r.body.changed, r.body.done], [200, 2, 0, true]);
    assert.deepEqual(mem.live("Projects/"), ["Projects/K/c.jpg"], "the moved photo survives the stale batch");
  });
}

test("H2 control: with identical upload times the 51b443bf time window accepts a stale tombstone; the etag condition does not", async () => {
  const mem = memoryBucket({ sameTime: true });
  await mem.seed("Projects/A/x.jpg", OLD);
  const read = await mem.bucket.head("Projects/A/x.jpg");
  await mem.bucket.put("Projects/A/x.jpg", NEW); // a different version, same millisecond (raw write)
  const ms = new Date(read.uploaded).getTime();
  const oldWindow = { uploadedAfter: new Date(ms - 1), uploadedBefore: new Date(ms + 1) };
  // Current rule first: refused, the newer bytes stay.
  assert.equal(await tombstone(mem.bucket, "Projects/A/x.jpg", read), null);
  assert.ok(same(mem.liveBytes("Projects/A/x.jpg"), NEW));
  // Old rule: the stale tombstone is accepted and the newer bytes are lost.
  const stored = await mem.bucket.put("Projects/A/x.jpg", new Uint8Array(0), { onlyIf: oldWindow });
  assert.ok(stored, "the time window cannot tell the versions apart");
  assert.equal(mem.liveBytes("Projects/A/x.jpg"), null);
});

test("the version condition uses no upload time and refuses to describe a tombstone", () => {
  const cond = liveVersionCondition({ size: 5, etag: "abc", uploaded: new Date() });
  assert.deepEqual(cond, { etagMatches: "abc" });
  assert.throws(() => liveVersionCondition({ size: 0, etag: "d41d8cd98f00b204e9800998ecf8427e" }));
  assert.throws(() => liveVersionCondition(null));
});

// ---------------------------------------------------------------------------
// Interruption at every step, then a retry from the replacement instance
// ---------------------------------------------------------------------------

function failNth(mem, method, key) {
  const real = mem.bucket[method];
  let armed = true;
  mem.bucket[method] = async (k, ...rest) => {
    if (armed && k === key) { armed = false; throw new Error(`simulated ${method} failure (instance reset)`); }
    return real.call(mem.bucket, k, ...rest);
  };
}

for (const [method, key] of [
  ["head", "Projects/A/x.jpg"], ["head", "Projects/B/x.jpg"], ["get", "Projects/A/x.jpg"], ["put", "Projects/B/x.jpg"],
]) {
  test(`interrupted at ${method} ${key} (before the copy): no loss, and a retry on the replacement completes the move`, async () => {
    const { mem, oldEnv, newEnv } = overlap();
    await mem.seed("Projects/A/x.jpg", OLD);
    failNth(mem, method, key);
    await renamePrefix(oldEnv);
    assert.deepEqual(mem.live("Projects/"), ["Projects/A/x.jpg"]);
    const retry = await renamePrefix(newEnv);
    assert.deepEqual([retry.status, retry.body.ok, retry.body.moved], [200, true, 1]);
    assert.deepEqual(mem.live("Projects/"), ["Projects/B/x.jpg"]);
    assert.ok(same(mem.liveBytes("Projects/B/x.jpg"), OLD));
  });
}

test("interrupted at the source tombstone (after the copy): both copies stay and the retry reports a conflict", async () => {
  const { mem, oldEnv, newEnv } = overlap();
  await mem.seed("Projects/A/x.jpg", OLD);
  failNth(mem, "put", "Projects/A/x.jpg");
  await renamePrefix(oldEnv);
  const retry = await renamePrefix(newEnv);
  assert.deepEqual([retry.status, retry.body.ok, retry.body.moved, retry.body.collisions], [200, false, 0, 1]);
  assert.deepEqual(mem.live("Projects/"), ["Projects/A/x.jpg", "Projects/B/x.jpg"]);
  assert.deepEqual(mem.deletes(), []);
});

// ---------------------------------------------------------------------------
// Tombstones: invisible to readers; their names stay retired
// ---------------------------------------------------------------------------

async function get(env, path) {
  const res = await worker.fetch(new Request(`${SITE}${path}`, { headers: { Cookie: await adminCookie() } }), env, ctx());
  return { status: res.status, body: await res.json() };
}

test("tombstones are hidden from list-images, highlights, project lists and single galleries", async () => {
  const { mem, newEnv } = overlap();
  await mem.seed("Projects/Gone/a.jpg", OLD);
  await mem.seed("Projects/Kept/a.jpg", OLD);
  await mem.seed("Highlights/h.jpg", OLD);
  assert.equal((await post(newEnv, "delete-project", { prefix: "Projects/Gone/", batched: true })).status, 200);
  assert.equal((await post(newEnv, "delete", { key: "Highlights/h.jpg" })).status, 200);
  assert.deepEqual(mem.keys("Projects/Gone/"), ["Projects/Gone/a.jpg"], "a tombstone remains in storage");

  assert.deepEqual((await get(newEnv, "/api/gallery-api/list-images?prefix=Projects/Gone/")).body.objects, []);
  assert.deepEqual((await get(newEnv, "/api/gallery-api/list-images?prefix=Projects/Kept/")).body.objects.map((o) => o.key), ["Projects/Kept/a.jpg"]);
  assert.equal((await get(newEnv, "/api/gallery-api?project=gone")).status, 404);
  assert.equal((await get(newEnv, "/api/gallery-api?project=kept")).status, 200);
  const hl = await get(newEnv, "/api/gallery-api?list=highlights");
  assert.deepEqual(hl.body.items, []);
  const all = await get(newEnv, "/api/gallery-api?all=1");
  assert.deepEqual(all.body.projects.map((p) => p.name ?? p.title ?? p.slug).length, 1, "only the live folder is listed");
});

test("an upload or rename onto a tombstoned (retired) name is refused and nothing changes", async () => {
  const { mem, newEnv } = overlap();
  await mem.seed("Projects/A/x.jpg", OLD);
  await mem.seed("Projects/A/y.jpg", NEW);
  assert.equal((await post(newEnv, "delete", { key: "Projects/A/x.jpg" })).status, 200);
  assert.equal(mem.liveBytes("Projects/A/x.jpg"), null);
  const r = await post(newEnv, "rename", { oldKey: "Projects/A/y.jpg", newKey: "Projects/A/x.jpg" });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /deleted or renamed/);
  assert.ok(same(mem.liveBytes("Projects/A/y.jpg"), NEW), "the source is kept");
  const u = await upload(newEnv, "Projects/A/x.jpg", OLD);
  assert.deepEqual([u.status, reasons(u)], [409, ["retired"]]);
  assert.equal(mem.liveBytes("Projects/A/x.jpg"), null);
  assert.equal((await post(newEnv, "delete", { key: "Projects/A/x.jpg" })).status, 200, "deleting a tombstone is a no-op");
  assert.deepEqual(mem.deletes(), []);
});

test("an upload never replaces an existing photo", async () => {
  const { mem, newEnv } = overlap();
  await mem.seed("Projects/A/x.jpg", OLD);
  const u = await upload(newEnv, "Projects/A/x.jpg", NEW);
  assert.deepEqual([u.status, reasons(u)], [409, ["exists"]]);
  assert.match(u.body.error, /Nothing was overwritten/);
  assert.ok(same(mem.liveBytes("Projects/A/x.jpg"), OLD));
});

test("folder cap: tombstones count, and uploads, renames and folder renames into a full folder are refused", async () => {
  const { mem, newEnv } = overlap();
  const name = (i) => `Projects/Full/${String(i).padStart(4, "0")}.jpg`;
  for (let i = 0; i < FOLDER_OBJECT_LIMIT; i++) await mem.seed(name(i), OLD);
  assert.equal((await post(newEnv, "delete", { key: name(0) })).status, 200, "a tombstone still occupies a slot");
  const u = await upload(newEnv, "Projects/Full/new.jpg", NEW);
  assert.deepEqual([u.status, reasons(u)], [409, ["folder-full"]]);
  await mem.seed("Projects/Src/a.jpg", NEW);
  const r = await post(newEnv, "rename", { oldKey: "Projects/Src/a.jpg", newKey: "Projects/Full/a.jpg" });
  assert.deepEqual([r.status, r.body.error], [409, "The destination folder is full"]);
  const rp = await post(newEnv, "rename-prefix", { oldPrefix: "Projects/Src/", newPrefix: "Projects/Full/sub/", batched: true });
  assert.deepEqual([rp.status, rp.body.folderFull, rp.body.moved], [409, true, 0]);
  assert.deepEqual(mem.live("Projects/Src/"), ["Projects/Src/a.jpg"], "nothing moved");
  // Other folders are unaffected.
  assert.equal((await upload(newEnv, "Projects/Other/new.jpg", NEW)).status, 200);
});

test("delete-project resumes past tombstones with next, and an old single-request page is walked server-side", async () => {
  const { mem, newEnv } = overlap();
  for (let i = 0; i < 450; i++) await mem.seed(`Projects/Big/${String(i).padStart(3, "0")}.jpg`, OLD);
  const first = await post(newEnv, "delete-project", { prefix: "Projects/Big/", batched: true });
  assert.deepEqual([first.body.deleted, first.body.done, typeof first.body.next], [200, false, "string"]);
  const second = await post(newEnv, "delete-project", { prefix: "Projects/Big/", batched: true, startAfter: first.body.next });
  assert.deepEqual([second.body.deleted, second.body.done], [200, false]);
  const legacy = await post(newEnv, "delete-project", { prefix: "Projects/Big/" }); // old page: no cursor
  assert.deepEqual([legacy.status, legacy.body.deleted, legacy.body.done], [200, 50, true]);
  assert.deepEqual(mem.live("Projects/Big/"), []);
  assert.equal((await post(newEnv, "delete-project", { prefix: "Projects/Big/", batched: true, startAfter: "Projects/Other/x" })).status, 400);
});

test("moveObject never removes the source when the destination write is refused", async () => {
  const mem = memoryBucket();
  await mem.seed("Projects/A/x.jpg", OLD);
  const gate = mem.pause("put", "Projects/B/x.jpg");
  const moving = moveObject(mem.bucket, "Projects/A/x.jpg", "Projects/B/x.jpg", UNLIMITED);
  await gate.reached;
  await mem.bucket.put("Projects/B/x.jpg", NEW);
  gate.release();
  assert.equal(await moving, "collision");
  assert.ok(same(mem.liveBytes("Projects/A/x.jpg"), OLD));
  assert.ok(same(mem.liveBytes("Projects/B/x.jpg"), NEW));
});

test("a folder whose first 50 keys are tombstones is still listed when it has live photos", async () => {
  const { mem, newEnv } = overlap();
  for (let i = 0; i < 60; i++) await mem.seed(`Projects/Deep/${String(i).padStart(3, "0")}.jpg`, OLD);
  await mem.seed("Projects/Deep/zz-live.jpg", NEW);
  for (let i = 0; i < 60; i++) {
    assert.equal((await post(newEnv, "delete", { key: `Projects/Deep/${String(i).padStart(3, "0")}.jpg` })).status, 200);
  }
  const all = await get(newEnv, "/api/gallery-api?all=1");
  const deep = all.body.projects.find((p) => p.prefix === "Projects/Deep/");
  assert.ok(deep, "folder still listed");
  assert.equal(deep.previews.length, 1);
});
