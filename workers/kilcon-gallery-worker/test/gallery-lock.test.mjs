// Regression tests for the 2026-12-06 independent review, finding KIL-1:
// a rename could delete a newer upload of its source (R2 has no conditional
// DELETE). Every admin gallery write runs through GalleryMutationLock (FIFO
// order within one instance) and, since the 2026-12-07 re-review, is an R2
// conditional PUT; removal writes a 0-byte tombstone. Since the 2026-12-08
// review admin keys are write-once (create-only, then one tombstone), so an
// upload never replaces a photo (gallery-mutations.js).
// Overlapping old/replacement instances: gallery-overlap.test.mjs.
//
// The bucket is a deterministic in-memory R2 (memoryBucket.mjs) that can stop
// any call at an exact point, so each interleaving the review named is forced,
// not left to timing: upload during the rename's listing, between its GET and
// PUT, between its PUT and DELETE, and a destination or source that changes
// between retries. Each test asserts the newer bytes survive.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import worker from "../src/index.js";
import { moveObject } from "../src/gallery-mutations.js";
import { memoryBucket } from "./memoryBucket.mjs";
import { lockNamespace } from "./galleryLockFixture.mjs";
import { JPEG, JPEG_EXIF } from "./imageFixtures.mjs";

const SITE = "https://kilcon.work";
const ADMIN_SECRET = "test-admin-secret";
const OLD = JPEG;
const NEW = JPEG_EXIF;

function setup() {
  const mem = memoryBucket();
  const env = {
    GALLERY_BUCKET: mem.bucket,
    GALLERY_LOCK: lockNamespace(mem.bucket),
    ADMIN_SECRET,
    SESSION_VERSION: "3",
    BUCKET_BASE_URL: "https://images.kilcon.work",
    FB_INTEGRATION_ENABLED: "false",
    READ_LIMITER: { limit: async () => ({ success: true }) },
    WRITE_LIMITER: { limit: async () => ({ success: true }) },
  };
  return { mem, env };
}

async function adminCookie() {
  const now = Math.floor(Date.now() / 1000);
  const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const payloadB64 = b64u(new TextEncoder().encode(JSON.stringify({ iat: now, exp: now + 600, ver: "3" })));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(ADMIN_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64)));
  return `admin_auth=${payloadB64}.${b64u(sig)}`;
}

const ctx = () => ({ waitUntil() {}, passThroughOnException() {} });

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
const renamePrefix = (env, extra = {}) =>
  post(env, "rename-prefix", { oldPrefix: "Projects/A/", newPrefix: "Projects/B/", batched: true, ...extra });

// Lets every runnable microtask and I/O callback run, so a call that is not
// blocked would have reached the bucket by now.
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const putsTo = (mem, key) => mem.calls.filter((c) => c === `put ${key}`).length;
const same = (a, b) => !!a && !!b && Buffer.from(a).equals(Buffer.from(b));

// ---------------------------------------------------------------------------
// The review's reproduction, through the real routes
// ---------------------------------------------------------------------------

test("review repro: a copy left by an interrupted attempt blocks the rename; nothing is overwritten or removed", async () => {
  const { mem, env } = setup();
  await mem.seed("Projects/A/x.jpg", OLD);
  await mem.seed("Projects/B/x.jpg", OLD); // copy left by an interrupted earlier attempt
  const up = await upload(env, "Projects/A/x.jpg", NEW);
  assert.equal(up.status, 409, "uploads never replace an existing photo (write-once keys)");
  assert.deepEqual(up.body.rejected.map((x) => x.reason), ["exists"]);

  const r = await renamePrefix(env);
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.ok, r.body.moved, r.body.collisions, r.body.collisionKeys], [false, 0, 1, ["Projects/A/x.jpg"]]);
  const single = await post(env, "rename", { oldKey: "Projects/A/x.jpg", newKey: "Projects/B/x.jpg" });
  assert.equal(single.status, 409);
  assert.ok(same(mem.liveBytes("Projects/A/x.jpg"), OLD) && same(mem.liveBytes("Projects/B/x.jpg"), OLD), "both copies kept");
  assert.deepEqual(mem.deletes(), []);
});

// ---------------------------------------------------------------------------
// Forced interleavings: an upload of the source arrives while a rename is
// mid-move. Uploads only create names, so it is refused, and the rename keeps
// the only copy.
// ---------------------------------------------------------------------------

for (const [label, method, key] of [
  ["during the rename's listing", "list", "Projects/A/"],
  ["between the rename's GET and PUT", "put", "Projects/B/x.jpg"],
  ["between the rename's copy and its source tombstone", "put", "Projects/A/x.jpg"],
]) {
  test(`upload ${label} waits for the rename, is refused, and the moved photo survives`, async () => {
    const { mem, env } = setup();
    await mem.seed("Projects/A/x.jpg", OLD);
    const gate = mem.pause(method, key);
    const renaming = renamePrefix(env);
    await gate.reached;
    const before = putsTo(mem, "Projects/A/x.jpg");

    const uploading = upload(env, "Projects/A/x.jpg", NEW);
    await settle();
    assert.equal(putsTo(mem, "Projects/A/x.jpg"), before, "the upload has not written while the rename is mid-move");

    gate.release();
    const [r, u] = await Promise.all([renaming, uploading]);
    assert.deepEqual([r.status, r.body.ok, r.body.moved, r.body.done], [200, true, 1, true]);
    assert.equal(u.status, 409);
    assert.deepEqual(u.body.rejected.map((x) => x.reason), ["retired"], "the moved-away name is retired");
    assert.ok(same(mem.liveBytes("Projects/B/x.jpg"), OLD), "the rename moved the bytes it read");
    assert.deepEqual(mem.live("Projects/"), ["Projects/B/x.jpg"]);
    assert.deepEqual(mem.deletes(), [], "the admin path sends no R2 DELETE");
  });
}

test("a single-file rename and an upload of its source are serialized the same way", async () => {
  const { mem, env } = setup();
  await mem.seed("Projects/A/x.jpg", OLD);
  const gate = mem.pause("put", "Projects/A/x.jpg");
  const renaming = post(env, "rename", { oldKey: "Projects/A/x.jpg", newKey: "Projects/A/y.jpg" });
  await gate.reached;
  const before = putsTo(mem, "Projects/A/x.jpg");
  const uploading = upload(env, "Projects/A/x.jpg", NEW);
  await settle();
  assert.equal(putsTo(mem, "Projects/A/x.jpg"), before);
  gate.release();
  assert.equal((await renaming).status, 200);
  assert.equal((await uploading).status, 409);
  assert.deepEqual(mem.live("Projects/"), ["Projects/A/y.jpg"]);
  assert.ok(same(mem.liveBytes("Projects/A/y.jpg"), OLD));
});

test("a delete of the destination during a move waits, and never removes the only copy", async () => {
  const { mem, env } = setup();
  await mem.seed("Projects/A/x.jpg", OLD);
  const gate = mem.pause("put", "Projects/B/x.jpg");
  const renaming = renamePrefix(env);
  await gate.reached;
  const putsBefore = putsTo(mem, "Projects/B/x.jpg");
  const deleting = post(env, "delete", { key: "Projects/B/x.jpg" });
  await settle();
  assert.equal(putsTo(mem, "Projects/B/x.jpg"), putsBefore, "the delete waits for the move");
  gate.release();
  assert.equal((await renaming).body.moved, 1);
  assert.equal((await deleting).status, 200);
  // The admin asked for both; the order is the order they arrived in.
  assert.deepEqual(mem.live("Projects/"), []);
});

// ---------------------------------------------------------------------------
// Retries after an interruption
// ---------------------------------------------------------------------------

function failOnce(mem, method, key) {
  const real = mem.bucket[method];
  let armed = true;
  mem.bucket[method] = async (k, ...rest) => {
    const name = Array.isArray(k) ? k.join(",") : typeof k === "object" ? k?.prefix : k;
    if (armed && name === key) { armed = false; throw new Error(`simulated ${method} failure`); }
    return real.call(mem.bucket, k, ...rest);
  };
}

test("interrupted before the source tombstone: both copies stay and a retry reports a conflict (no 'already moved' shortcut)", async () => {
  const { mem, env } = setup();
  await mem.seed("Projects/A/x.jpg", OLD);
  failOnce(mem, "put", "Projects/A/x.jpg");
  const first = await renamePrefix(env);
  assert.deepEqual([first.body.failed, first.body.failedKeys], [1, ["Projects/A/x.jpg"]]);
  assert.ok(mem.liveBytes("Projects/A/x.jpg") && mem.liveBytes("Projects/B/x.jpg"), "both copies exist; nothing lost");

  const retry = await renamePrefix(env);
  assert.deepEqual([retry.body.ok, retry.body.moved, retry.body.collisions], [false, 0, 1]);
  const single = await post(env, "rename", { oldKey: "Projects/A/x.jpg", newKey: "Projects/B/x.jpg" });
  assert.equal(single.status, 409);
  assert.deepEqual(mem.live("Projects/"), ["Projects/A/x.jpg", "Projects/B/x.jpg"], "both copies kept");
  assert.equal("alreadyMoved" in retry.body, false);
  assert.deepEqual(mem.deletes(), []);
});

test("interrupted, then the admin resolves the duplicate by deleting the source copy", async () => {
  const { mem, env } = setup();
  await mem.seed("Projects/A/x.jpg", OLD);
  failOnce(mem, "put", "Projects/A/x.jpg");
  await renamePrefix(env);
  assert.equal((await upload(env, "Projects/B/x.jpg", NEW)).status, 409, "the destination copy is not replaced");
  assert.equal((await post(env, "delete", { key: "Projects/A/x.jpg" })).status, 200);
  assert.deepEqual(mem.live("Projects/"), ["Projects/B/x.jpg"]);
  assert.ok(same(mem.liveBytes("Projects/B/x.jpg"), OLD));
});

test("a failed operation does not leave the lock held", async () => {
  const { mem, env } = setup();
  await mem.seed("Projects/A/x.jpg", OLD);
  failOnce(mem, "list", "Projects/A/");
  const failed = await renamePrefix(env);
  assert.deepEqual([failed.status, failed.body.ok, failed.body.moved], [500, false, 0]);
  assert.equal((await upload(env, "Projects/A/y.jpg", NEW)).status, 200);
  assert.equal((await renamePrefix(env)).body.moved, 2);
});

// ---------------------------------------------------------------------------
// Fail closed without the lock, and the lock's own input checks
// ---------------------------------------------------------------------------

test("without the GALLERY_LOCK binding every admin gallery write is refused and storage is untouched", async () => {
  const { mem, env } = setup();
  await mem.seed("Projects/A/x.jpg", OLD);
  const before = mem.calls.length;
  const noLock = { ...env, GALLERY_LOCK: undefined };
  for (const [path, body] of [
    ["rename", { oldKey: "Projects/A/x.jpg", newKey: "Projects/A/y.jpg" }],
    ["rename-prefix", { oldPrefix: "Projects/A/", newPrefix: "Projects/B/", batched: true }],
    ["delete", { key: "Projects/A/x.jpg" }],
    ["delete-project", { prefix: "Projects/A/", batched: true }],
  ]) {
    assert.equal((await post(noLock, path, body)).status, 500, path);
  }
  const form = new FormData();
  form.append("Projects/A/z.jpg", new File([NEW], "z.jpg", { type: "image/jpeg" }));
  assert.equal((await post(noLock, "upload", form)).status, 500, "upload");
  assert.equal(mem.calls.length, before, "no R2 call was made");
  assert.deepEqual(mem.keys(), ["Projects/A/x.jpg"]);
});

test("the lock rejects keys and prefixes outside the admin gallery folders", async () => {
  const { mem, env } = setup();
  const lock = env.GALLERY_LOCK.get(env.GALLERY_LOCK.idFromName("gallery-bucket"));
  const stream = () => new Response(NEW).body;
  await assert.rejects(lock.upload("Facebook/1.jpg", stream(), NEW.length, "image/jpeg"));
  await assert.rejects(lock.upload("Projects/../Reviews/x.jpg", stream(), NEW.length, "image/jpeg"));
  await assert.rejects(lock.remove("Reviews/data/r_1.json"));
  await assert.rejects(lock.move("Projects/A/x.jpg", "Projects/A/x.jpg"));
  await assert.rejects(lock.move("Projects/A/x.jpg", "Facebook/x.jpg"));
  await assert.rejects(lock.renameBatch("Projects/A/", "Projects/B/", "Projects/C/x.jpg"));
  await assert.rejects(lock.deleteBatch("Reviews/"));
  await assert.rejects(lock.deleteBatch("Projects/A"), "prefix must be a folder");
  assert.deepEqual(mem.calls, []);
});

test("the Worker makes no direct gallery-bucket writes; every write goes through the lock", async () => {
  const src = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /\b(?:bucket|GALLERY_BUCKET)\s*\.\s*(?:put|delete)\s*\(/);
  for (const method of ["upload", "remove", "move", "renameBatch", "deleteBatch"]) {
    assert.match(src, new RegExp(`lock\\.${method}\\(`), method);
  }
});

// ---------------------------------------------------------------------------
// Control: the harness really reaches the dangerous interleaving
// ---------------------------------------------------------------------------

// The 2026-12-06 move (39f3b32e97a9f236): unconditional DELETE of the source.
async function legacyMove(bucket, oldKey, newKey) {
  const src = await bucket.head(oldKey);
  const got = await bucket.get(oldKey);
  await bucket.put(newKey, got.body, { onlyIf: new Headers({ "If-None-Match": "*" }) });
  await bucket.delete(oldKey);
  return src ? "moved" : "missing";
}

test("control: the previous unconditional-DELETE move loses a newer upload in the same interleaving", async () => {
  const mem = memoryBucket();
  await mem.seed("Projects/A/x.jpg", OLD);
  const gate = mem.pause("delete", "Projects/A/x.jpg");
  const moving = legacyMove(mem.bucket, "Projects/A/x.jpg", "Projects/B/x.jpg");
  await gate.reached;
  await mem.bucket.put("Projects/A/x.jpg", NEW); // a writer the lock does not cover
  gate.release();
  await moving;
  assert.equal(mem.bytes("Projects/A/x.jpg"), null, "unconditional delete: the newer bytes are gone");
});

test("moveObject alone (no lock) keeps a newer upload that lands before its source tombstone", async () => {
  const mem = memoryBucket();
  await mem.seed("Projects/A/x.jpg", OLD);
  const gate = mem.pause("put", "Projects/A/x.jpg");
  const moving = moveObject(mem.bucket, "Projects/A/x.jpg", "Projects/B/x.jpg", { take: async () => true, giveBack() {} });
  await gate.reached;
  await mem.bucket.put("Projects/A/x.jpg", NEW); // a writer the lock does not cover
  gate.release();
  assert.equal(await moving, "changed");
  assert.ok(same(mem.liveBytes("Projects/A/x.jpg"), NEW), "newer bytes kept");
  assert.ok(same(mem.liveBytes("Projects/B/x.jpg"), OLD), "copy kept");
});

test("the admin mutation code never calls R2 delete", async () => {
  const src = await readFile(new URL("../src/gallery-mutations.js", import.meta.url), "utf8");
  assert.doesNotMatch(src.replace(/\/\/.*$/gm, ""), /\.delete\s*\(/);
});
