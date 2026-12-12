// Regressions for the 2026-12-08 write-once review's remaining Medium finding:
// the folder cap read a count and then wrote, so overlapping Durable Object
// instances (each with its own FIFO) could all pass the check, and root-level
// keys skipped the cap. The cap is now a durable reservation in the lock's
// SQLite storage (FolderCapacity in gallery-mutations.js), shared by every
// instance of the one Durable Object and unavailable to a replaced instance.
// Storage is the in-memory stand-in from doStorageFixture.mjs; the real SQLite
// path runs in gallery-lock.workerd.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import { GalleryMutationLock, FOLDER_OBJECT_LIMIT, storeObject, FolderCapacity } from "../src/gallery-mutations.js";
import { memoryBucket } from "./memoryBucket.mjs";
import { doStorage } from "./doStorageFixture.mjs";

const pad = (i) => String(i).padStart(4, "0");
const EMPTY = new Uint8Array(0);
const env = (bucket) => ({ GALLERY_BUCKET: bucket, BUCKET_BASE_URL: "https://images.kilcon.work", FB_INTEGRATION_ENABLED: "false" });
const reader = async (bucket, query) => {
  const res = await worker.fetch(new Request(`https://kilcon.work/api/gallery-api?${query}`), env(bucket), { waitUntil() {} });
  return { status: res.status, body: await res.json() };
};
const stream = (s) => new Response(s).body;

/** n instances of one Durable Object over one bucket, sharing its storage. */
function instances(bucket, n) {
  const storage = doStorage();
  const ctxs = Array.from({ length: n }, () => storage.ctx());
  return { storage, ctxs, locks: ctxs.map((ctx) => new GalleryMutationLock(ctx, { GALLERY_BUCKET: bucket })) };
}

for (const sameTime of [false, true]) {
  test(`review repro (${sameTime ? "identical" : "distinct"} upload times): three overlapping folder renames stop at the cap and every photo stays visible`, async () => {
    const m = memoryBucket({ sameTime });
    for (let i = 0; i < 800; i++) await m.seed(`Projects/Dst/0-${pad(i)}.jpg`, EMPTY);
    for (const name of ["A", "B", "C"]) {
      for (let i = 0; i < 100; i++) await m.seed(`Projects/${name}/${name}-${pad(i)}.jpg`, `photo-${name}-${i}`);
    }
    const { locks, storage } = instances(m.bucket, 3);

    // A and B each stop at their first destination PUT (after reserving it).
    const first = m.pause("put", "Projects/Dst/A-0000.jpg");
    const a = locks[0].renameBatch("Projects/A/", "Projects/Dst/");
    await first.reached;
    const second = m.pause("put", "Projects/Dst/B-0000.jpg");
    const b = locks[1].renameBatch("Projects/B/", "Projects/Dst/");
    await second.reached;
    const cr = await locks[2].renameBatch("Projects/C/", "Projects/Dst/");
    second.release();
    const br = await b;
    first.release();
    const ar = await a;

    assert.deepEqual([ar.moved, br.moved, cr.moved], [1, 1, 98]);
    assert.ok(ar.folderFull && br.folderFull && cr.folderFull, "every batch reports the full folder");
    assert.equal(m.keys("Projects/Dst/").length, FOLDER_OBJECT_LIMIT, "stored objects never exceed the cap");
    assert.equal(storage.used("Projects/Dst/"), FOLDER_OBJECT_LIMIT);

    // No photo is lost or hidden: each is live in its source or the destination,
    // and the public gallery shows every live destination photo in one page.
    const live = ["A", "B", "C"].reduce((n, x) => n + m.live(`Projects/${x}/`).length, 0) + m.live("Projects/Dst/").length;
    assert.equal(live, 300);
    const g = await reader(m.bucket, "project=dst");
    assert.equal(g.status, 200);
    assert.equal(g.body.items.length, m.live("Projects/Dst/").length);
    assert.equal(g.body.truncated, undefined);
    assert.deepEqual(m.deletes(), []);
  });
}

test("a folder rename stops at the cap; files not moved stay in the old folder (route 409: gallery-overlap.test.mjs)", async () => {
  const m = memoryBucket();
  for (let i = 0; i < FOLDER_OBJECT_LIMIT - 1; i++) await m.seed(`Projects/Dst/0-${pad(i)}.jpg`, EMPTY);
  for (let i = 0; i < 3; i++) await m.seed(`Projects/S/${pad(i)}.jpg`, `p${i}`);
  const { locks } = instances(m.bucket, 1);
  const r = await locks[0].renameBatch("Projects/S/", "Projects/Dst/");
  assert.deepEqual([r.moved, r.folderFull, r.done, r.ok], [1, true, true, false]);
  assert.equal(m.live("Projects/S/").length, 2, "the rest stay in the old folder");
});

test("many overlapping instances uploading into one folder never exceed the cap", async () => {
  const m = memoryBucket({ sameTime: true });
  for (let i = 0; i < FOLDER_OBJECT_LIMIT - 5; i++) await m.seed(`Projects/F/0-${pad(i)}.jpg`, EMPTY);
  const { locks } = instances(m.bucket, 6);
  const outcomes = await Promise.all(locks.flatMap((lock, j) =>
    [0, 1, 2].map((i) => lock.upload(`Projects/F/n-${j}-${i}.jpg`, stream("img"), 3, "image/jpeg"))));
  assert.equal(outcomes.filter((o) => o === "stored").length, 5);
  assert.equal(outcomes.filter((o) => o === "folder-full").length, 13);
  assert.equal(m.keys("Projects/F/").length, FOLDER_OBJECT_LIMIT);
});

test("root-level files are their own capacity unit, counted without the category's projects", async () => {
  const m = memoryBucket();
  for (let i = 0; i < FOLDER_OBJECT_LIMIT; i++) await m.seed(`Furniture/${pad(i)}.jpg`, "photo");
  const { locks } = instances(m.bucket, 1);
  assert.equal(await locks[0].upload("Furniture/new.jpg", stream("photo"), 5, "image/jpeg"), "folder-full");
  assert.equal(await locks[0].move("Projects/x.jpg", "Furniture/x.jpg"), "missing", "no source: nothing reserved");
  await m.seed("Projects/P/a.jpg", "photo");
  assert.equal(await locks[0].move("Projects/P/a.jpg", "Furniture/a.jpg"), "folder-full");
  assert.equal(m.keys("Furniture/").length, FOLDER_OBJECT_LIMIT);
  assert.ok(m.live("Projects/P/").length === 1, "source kept");

  // A full root does not block its project folders, and project files do not fill the root.
  const p = memoryBucket();
  for (let i = 0; i < FOLDER_OBJECT_LIMIT; i++) await p.seed(`Projects/Big/${pad(i)}.jpg`, "photo");
  const { locks: pl } = instances(p.bucket, 1);
  assert.equal(await pl[0].upload("Projects/root.jpg", stream("photo"), 5, "image/jpeg"), "stored");
  assert.equal(await pl[0].upload("Projects/Big/more.jpg", stream("photo"), 5, "image/jpeg"), "folder-full");
});

test("the reviewer's root-level probe: 1,000 root files, one more upload is refused", async () => {
  const root = memoryBucket();
  for (let i = 0; i < 1000; i++) await root.seed(`Projects/${i}.jpg`, "photo");
  const { locks } = instances(root.bucket, 1);
  assert.equal(await locks[0].upload("Projects/new.jpg", stream("photo"), 5, "image/jpeg"), "folder-full");
  assert.equal(root.keys("Projects/").length, 1000);
});

test("a replaced instance cannot reserve, so it cannot create; its earlier reservations still count", async () => {
  const m = memoryBucket();
  await m.seed("Projects/A/x.jpg", "photo");
  // locks[0] and locks[2] are old instances, locks[1] their replacement.
  const { locks, ctxs, storage } = instances(m.bucket, 3);
  // Old instance reserves and stops at its PUT, then is replaced.
  const gate = m.pause("put", "Projects/B/x.jpg");
  const stale = locks[0].move("Projects/A/x.jpg", "Projects/B/x.jpg");
  await gate.reached;
  storage.fence(ctxs[0]);
  storage.fence(ctxs[2]);
  assert.equal(storage.used("Projects/B/"), 1, "the reservation is durable");
  await assert.rejects(locks[2].upload("Projects/B/y.jpg", stream("photo"), 5, "image/jpeg"), /fenced/);
  await assert.rejects(locks[2].move("Projects/A/x.jpg", "Projects/C/x.jpg"), /fenced/);
  assert.equal(m.liveBytes("Projects/C/x.jpg"), null, "no create without a reservation");
  // The replacement sees the old reservation.
  assert.equal(await locks[1].upload("Projects/B/z.jpg", stream("photo"), 5, "image/jpeg"), "stored");
  assert.equal(storage.used("Projects/B/"), 2);
  gate.release();
  assert.equal(await stale, "moved", "a create reserved before replacement may still land; it was counted");
  assert.equal(m.live("Projects/").length, 2);
});

test("an unknown create outcome keeps its slot; a definite refusal returns it", async () => {
  const m = memoryBucket();
  const storage = doStorage();
  const cap = new FolderCapacity(storage.ctx().storage, m.bucket);
  const realPut = m.bucket.put;
  m.bucket.put = async () => { throw new Error("network reset"); };
  await assert.rejects(storeObject(m.bucket, "Projects/A/x.jpg", "abc", "image/jpeg", cap));
  assert.equal(storage.used("Projects/A/"), 1, "unknown outcome: slot kept");
  m.bucket.put = realPut;
  // Refused create (someone created the key between HEAD and PUT).
  const gate = m.pause("put", "Projects/A/y.jpg");
  const racing = storeObject(m.bucket, "Projects/A/y.jpg", "abc", "image/jpeg", cap);
  await gate.reached;
  await m.bucket.put("Projects/A/y.jpg", "other", { onlyIf: new Headers({ "If-None-Match": "*" }) });
  gate.release();
  assert.equal(await racing, "exists");
  assert.equal(storage.used("Projects/A/"), 1, "refused create: slot returned");
});

test("creates fail closed without durable storage", async () => {
  const m = memoryBucket();
  const lock = new GalleryMutationLock({}, { GALLERY_BUCKET: m.bucket });
  await assert.rejects(lock.upload("Projects/A/x.jpg", stream("abc"), 3, "image/jpeg"), /capacity storage unavailable/);
  await m.seed("Projects/A/y.jpg", "abc");
  await assert.rejects(lock.move("Projects/A/y.jpg", "Projects/B/y.jpg"), /capacity storage unavailable/);
  assert.deepEqual(m.keys(), ["Projects/A/y.jpg"]);
  assert.equal(await lock.remove("Projects/A/y.jpg"), "removed", "deletes need no slot");
});

test("a page that still overflows (writes outside the Worker) is flagged, never silently cut", async () => {
  const m = memoryBucket();
  for (let i = 0; i < 1001; i++) await m.seed(`Projects/Over/${pad(i)}.jpg`, "photo");
  const g = await reader(m.bucket, "project=over");
  assert.equal(g.status, 200);
  assert.equal(g.body.truncated, true);
  for (let i = 0; i < 1001; i++) await m.seed(`Highlights/${pad(i)}.jpg`, "photo");
  const h = await reader(m.bucket, "list=highlights");
  assert.equal(h.body.truncated, true);
});
