// DB-2 resource bounds: R2 list/get/put/delete work per request stays bounded,
// and the batched admin folder operations resume and are safe to retry.
// Local Miniflare R2 only (persist: false); no network, no production data.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { getPlatformProxy } from "wrangler";

import worker from "../src/index.js";
import { listReviewsBounded, putReview, dataKey } from "../src/reviewPrivacy.js";
import { JPEG } from "./imageFixtures.mjs";
import { withLock } from "./galleryLockFixture.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const SITE = "https://kilcon.work";
const ADMIN_SECRET = "test-admin-secret";

let proxy;
let baseEnv;

const makeEnv = (overrides = {}) => withLock(baseEnv, {
  FB_INTEGRATION_ENABLED: "false",
  READ_LIMITER: { limit: async () => ({ success: true }) },
  WRITE_LIMITER: { limit: async () => ({ success: true }) },
  ADMIN_SECRET,
  SESSION_VERSION: "3",
  ...overrides,
});
const ctx = () => ({ waitUntil() {}, passThroughOnException() {} });

async function adminCookie() {
  const now = Math.floor(Date.now() / 1000);
  const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const payloadB64 = b64u(new TextEncoder().encode(JSON.stringify({ iat: now, exp: now + 600, ver: "3" })));
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(ADMIN_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64)));
  return `admin_auth=${payloadB64}.${b64u(sig)}`;
}

async function call(url, { method = "GET", body, admin = false, env = makeEnv() } = {}) {
  const headers = {};
  if (admin) headers.Cookie = await adminCookie();
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const init = { method, headers, body: body === undefined ? undefined : JSON.stringify(body) };
  return worker.fetch(new Request(`${SITE}${url}`, init), env, ctx());
}

// Live keys (what readers show). Removed admin objects stay as 0-byte
// tombstones (gallery-mutations.js); pass { all: true } to include them.
async function keys(bucket, prefix = "", { all = false } = {}) {
  const out = [];
  let cursor;
  do {
    const res = await bucket.list({ prefix, cursor });
    out.push(...res.objects.filter((o) => all || o.size > 0).map((o) => o.key));
    cursor = res.truncated ? res.cursor : undefined;
  } while (cursor);
  return out.sort();
}

async function seed(bucket, list, bytes = JPEG) {
  // Bounded concurrency keeps the local R2 simulator responsive.
  for (let i = 0; i < list.length; i += 50) {
    await Promise.all(list.slice(i, i + 50).map((k) => bucket.put(k, bytes, { httpMetadata: { contentType: "image/jpeg" } })));
  }
}

// Records every list() call so tests can check per-request R2 work.
function spyBucket(bucket) {
  const calls = [];
  return {
    calls,
    bucket: new Proxy(bucket, {
      get(target, prop) {
        if (prop === "list") return (opts) => { calls.push(opts || {}); return target.list(opts); };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }),
  };
}

before(async () => {
  proxy = await getPlatformProxy({
    configPath: path.join(repoRoot, "workers/kilcon-gallery-worker/wrangler.toml"),
    persist: false,
  });
  baseEnv = proxy.env;
});

after(async () => {
  await proxy?.dispose();
});

beforeEach(async () => {
  for (const b of [baseEnv.GALLERY_BUCKET, baseEnv.PRIVATE_BUCKET]) {
    const k = await keys(b, "", { all: true });
    for (let i = 0; i < k.length; i += 1000) await b.delete(k.slice(i, i + 1000));
  }
});

const pad = (n) => String(n).padStart(4, "0");

// ---------------------------------------------------------------------------
// Public gallery lists
// ---------------------------------------------------------------------------

test("public project list: per-request work is bounded and the rest is paged with next", async () => {
  const folders = Array.from({ length: 205 }, (_, i) => `Projects/Job ${pad(i)}/`);
  await seed(baseEnv.GALLERY_BUCKET, folders.map((f) => `${f}a.jpg`));
  // One big folder: its preview read must not list all 120 objects.
  await seed(baseEnv.GALLERY_BUCKET, Array.from({ length: 120 }, (_, i) => `Projects/Job 0000/${pad(i)}.jpg`));

  const spy = spyBucket(baseEnv.GALLERY_BUCKET);
  const res = await call("/api/gallery-api?list=projects", { env: makeEnv({ GALLERY_BUCKET: spy.bucket }) });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.projects.length, 200, "folder cap per request");
  assert.equal(body.truncated, true, "the cap is reported");
  assert.equal(body.next, "Projects/Job 0199/", "resume token is the last folder served");
  assert.equal(body.projects[0].previews.length, 3);
  // root + category + one bounded preview list per kept folder
  assert.equal(spy.calls.length, 2 + 200);
  const previewCalls = spy.calls.filter((c) => c.prefix?.startsWith("Projects/Job "));
  assert.ok(previewCalls.every((c) => c.limit === 50), "preview lists are limited");

  const page2 = await (await call(`/api/gallery-api?list=projects&after=${encodeURIComponent(body.next)}`)).json();
  assert.equal(page2.projects.length, 5);
  assert.equal(page2.next, undefined, "last page");
  const all = [...body.projects, ...page2.projects].map((p) => p.prefix);
  assert.equal(new Set(all).size, 205, "no folder repeated or skipped");
});

test("public project list: small categories are unchanged and not marked truncated", async () => {
  await seed(baseEnv.GALLERY_BUCKET, ["Projects/Deck/1.jpg", "Projects/Deck/2.jpg", "Projects/Porch/1.jpg"]);
  const body = await (await call("/api/gallery-api?list=projects")).json();
  assert.deepEqual(body.projects.map((p) => p.name).sort(), ["Deck", "Porch"]);
  assert.equal(body.truncated, undefined);
});

test("public single gallery: one explicitly limited R2 list", async () => {
  await seed(baseEnv.GALLERY_BUCKET, ["Projects/Deck/1.jpg", "Projects/Deck/2.jpg"]);
  const spy = spyBucket(baseEnv.GALLERY_BUCKET);
  const res = await call("/api/gallery-api?project=projects/deck", { env: makeEnv({ GALLERY_BUCKET: spy.bucket }) });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).items.length, 2);
  const itemList = spy.calls.find((c) => c.prefix === "Projects/Deck/" && !c.delimiter);
  assert.equal(itemList.limit, 1000);
});

test("public gallery routes never reach Reviews/ through a slug", async () => {
  await seed(baseEnv.GALLERY_BUCKET, ["Reviews/photos/r_x/1.jpg"]);
  assert.equal((await call("/api/gallery-api?project=reviews")).status, 404);
  assert.equal((await call("/api/gallery-api?project=photos")).status, 404);
});

// ---------------------------------------------------------------------------
// Admin list-images pagination
// ---------------------------------------------------------------------------

test("admin list-images pages with an opaque cursor and validates it", async () => {
  await seed(baseEnv.GALLERY_BUCKET, Array.from({ length: 620 }, (_, i) => `Projects/Big/${pad(i)}.jpg`));
  const first = await (await call("/api/gallery-api/list-images?prefix=Projects/Big/", { admin: true })).json();
  assert.equal(first.objects.length, 500);
  assert.equal(typeof first.cursor, "string");
  const second = await (await call(`/api/gallery-api/list-images?${new URLSearchParams({ prefix: "Projects/Big/", cursor: first.cursor })}`, { admin: true })).json();
  assert.equal(second.objects.length, 120);
  assert.equal(second.cursor, undefined);
  const all = new Set([...first.objects, ...second.objects].map((o) => o.key));
  assert.equal(all.size, 620, "no duplicates or gaps");

  const bad = await call(`/api/gallery-api/list-images?${new URLSearchParams({ prefix: "Projects/Big/", cursor: "a b\n" })}`, { admin: true });
  assert.equal(bad.status, 400);
  assert.equal((await call("/api/gallery-api/list-images?prefix=Projects/Big/")).status, 401, "still admin-only");
});

// ---------------------------------------------------------------------------
// Admin delete-project: bounded, resumable, idempotent
// ---------------------------------------------------------------------------

async function deleteAll(prefix, { maxRounds = 20 } = {}) {
  const rounds = [];
  let next;
  for (let i = 0; i < maxRounds; i++) {
    const res = await call("/api/gallery-api/delete-project", { method: "POST", admin: true, body: { prefix, batched: true, ...(next ? { startAfter: next } : {}) } });
    const data = await res.json();
    rounds.push({ status: res.status, ...data });
    if (res.status !== 200 || data.done !== false) break;
    next = data.next;
  }
  return rounds;
}

test("admin delete-project tombstones in batches of at most 200 and resumes with next", async () => {
  await seed(baseEnv.GALLERY_BUCKET, Array.from({ length: 1205 }, (_, i) => `Projects/Old/${pad(i)}.jpg`));
  await seed(baseEnv.GALLERY_BUCKET, ["Projects/Keep/1.jpg"]);

  const rounds = await deleteAll("Projects/Old/");
  assert.equal(rounds.length, 7);
  assert.ok(rounds.every((r) => r.status === 200 && r.ok === true && r.changed === 0 && r.deleted <= 200));
  assert.equal(rounds.reduce((n, r) => n + r.deleted, 0), 1205);
  assert.equal(rounds.at(-1).done, true);
  // Retrying a finished delete is harmless: it only walks tombstones.
  const again = await deleteAll("Projects/Old/");
  assert.equal(again.reduce((n, r) => n + r.deleted, 0), 0);
  assert.ok(again.every((r) => r.ok === true));
  assert.equal((await keys(baseEnv.GALLERY_BUCKET, "Projects/Old/", { all: true })).length, 1205, "tombstones, not deletes");

  assert.deepEqual(await keys(baseEnv.GALLERY_BUCKET, "Projects/Old/"), []);
  assert.deepEqual(await keys(baseEnv.GALLERY_BUCKET, "Projects/Keep/"), ["Projects/Keep/1.jpg"]);
  assert.equal((await call("/api/gallery-api/delete-project", { method: "POST", body: { prefix: "Projects/Keep/" } })).status, 401);
});

// ---------------------------------------------------------------------------
// Admin rename-prefix: bounded, resumable, idempotent
// ---------------------------------------------------------------------------

async function renameAll(body, { maxRounds = 20, env } = {}) {
  const rounds = [];
  let next;
  for (let i = 0; i < maxRounds; i++) {
    const res = await call("/api/gallery-api/rename-prefix", { method: "POST", admin: true, env, body: { ...body, batched: true, ...(next ? { startAfter: next } : {}) } });
    const data = await res.json();
    rounds.push({ status: res.status, ...data });
    if (res.status !== 200 || data.done !== false) break;
    next = data.next;
  }
  return rounds;
}

test("admin rename-prefix moves at most 100 objects per request and resumes past skipped keys", async () => {
  const images = Array.from({ length: 230 }, (_, i) => `Projects/From/${pad(i)}.jpg`);
  await seed(baseEnv.GALLERY_BUCKET, images);
  // Non-image keys are skipped (left in place) and must not stall the walk.
  await seed(baseEnv.GALLERY_BUCKET, ["Projects/From/0050-notes.txt", "Projects/From/zz-readme.txt"], new TextEncoder().encode("x"));

  const rounds = await renameAll({ oldPrefix: "Projects/From/", newPrefix: "Projects/To/" });
  assert.equal(rounds.at(-1).done, true);
  assert.ok(rounds.length >= 3 && rounds.length <= 4, `rounds: ${rounds.length}`);
  assert.ok(rounds.every((r) => r.status === 200 && r.moved <= 100));
  assert.equal(rounds.reduce((n, r) => n + r.moved, 0), 230);

  assert.deepEqual(await keys(baseEnv.GALLERY_BUCKET, "Projects/To/"), images.map((k) => k.replace("/From/", "/To/")).sort());
  assert.deepEqual(await keys(baseEnv.GALLERY_BUCKET, "Projects/From/"), ["Projects/From/0050-notes.txt", "Projects/From/zz-readme.txt"]);
});

test("admin rename-prefix: a retried batch is idempotent", async () => {
  await seed(baseEnv.GALLERY_BUCKET, Array.from({ length: 150 }, (_, i) => `Projects/A/${pad(i)}.jpg`));
  const body = { oldPrefix: "Projects/A/", newPrefix: "Projects/B/", batched: true };
  const first = await (await call("/api/gallery-api/rename-prefix", { method: "POST", admin: true, body })).json();
  assert.equal(first.done, false);
  // The response was "lost"; the client repeats the same first request.
  const again = await (await call("/api/gallery-api/rename-prefix", { method: "POST", admin: true, body })).json();
  assert.deepEqual([again.ok, again.moved, again.done], [true, 0, false], "the repeated batch only passes tombstones");
  const rest = await renameAll({ oldPrefix: "Projects/A/", newPrefix: "Projects/B/", startAfter: again.next });
  assert.equal(rest.reduce((n, r) => n + r.moved, 0), 50, "only the remaining objects move");
  assert.equal(rest.at(-1).done, true);
  assert.equal((await keys(baseEnv.GALLERY_BUCKET, "Projects/B/")).length, 150);
  assert.deepEqual(await keys(baseEnv.GALLERY_BUCKET, "Projects/A/"), []);
});

test("admin rename-prefix rejects nesting, foreign resume keys, root changes and non-admins", async () => {
  await seed(baseEnv.GALLERY_BUCKET, ["Projects/A/1.jpg"]);
  const post = (body, admin = true) => call("/api/gallery-api/rename-prefix", { method: "POST", admin, body });
  assert.equal((await post({ oldPrefix: "Projects/A/", newPrefix: "Projects/A/B/" })).status, 400);
  assert.equal((await post({ oldPrefix: "Projects/A/B/", newPrefix: "Projects/A/" })).status, 400);
  assert.equal((await post({ oldPrefix: "Projects/A/", newPrefix: "Projects/A/" })).status, 400);
  assert.equal((await post({ oldPrefix: "Projects/A/", newPrefix: "Furniture/A/" })).status, 400);
  assert.equal((await post({ oldPrefix: "Projects/A/", newPrefix: "Projects/C/", startAfter: "Reviews/data/r_x.json" })).status, 400);
  assert.equal((await post({ oldPrefix: "Projects/A/", newPrefix: "Projects/C/", startAfter: 5 })).status, 400);
  assert.equal((await post({ oldPrefix: "Projects/A/", newPrefix: "Projects/C/" }, false)).status, 401);
  assert.deepEqual(await keys(baseEnv.GALLERY_BUCKET), ["Projects/A/1.jpg"], "nothing moved");
});

// ---------------------------------------------------------------------------
// Review record ceiling
// ---------------------------------------------------------------------------

const review = (id, status = "approved") => ({
  id, status, rating: 5, text: "Great work", clientNamePublic: "A.", projectType: "deck",
  createdAt: new Date(2026, 0, 1).toISOString(),
});

test("review reads stop at the record ceiling; private records are read first and win", async () => {
  for (let i = 0; i < 5; i++) await putReview(baseEnv, review(`r_p${i}`));
  // A legacy public copy of r_p0 must not override the private record.
  await baseEnv.GALLERY_BUCKET.put(dataKey("r_p0"), JSON.stringify({ ...review("r_p0"), text: "legacy" }));
  await baseEnv.GALLERY_BUCKET.put(dataKey("r_legacy"), JSON.stringify(review("r_legacy")));

  const full = await listReviewsBounded(baseEnv);
  assert.equal(full.truncated, false);
  assert.equal(full.reviews.length, 6);
  assert.equal(full.reviews.find((r) => r.id === "r_p0").text, "Great work");

  const capped = await listReviewsBounded(baseEnv, 5);
  assert.equal(capped.truncated, true);
  assert.deepEqual(capped.reviews.map((r) => r.id).sort(), ["r_p0", "r_p1", "r_p2", "r_p3", "r_p4"]);
});

test("public review list still filters to approved reviews", async () => {
  await putReview(baseEnv, review("r_ok"));
  await putReview(baseEnv, review("r_wait", "pending"));
  const body = await (await call("/api/reviews")).json();
  assert.deepEqual(body.reviews.map((r) => r.id), ["r_ok"]);
  const admin = await (await call("/api/reviews/admin/list", { admin: true })).json();
  assert.equal(admin.reviews.length, 2);
  assert.equal(admin.truncated, undefined);
  // Explicit admin fields: the internal storage key is not returned.
  assert.ok(admin.reviews.every((r) => !("photoKey" in r)));
  assert.deepEqual(Object.keys(admin.reviews[0]).sort(), [
    "adminReply", "adminReplyAt", "allowMarketing", "clientNameFull", "clientNamePublic", "createdAt",
    "featured", "id", "location", "photoUrl", "projectType", "rating", "status", "text",
  ]);
});

// ===========================================================================
// Paging edge cases
// ===========================================================================

// A bucket whose chosen methods are replaced (fault and race injection).
function wrapBucket(bucket, overrides) {
  return new Proxy(bucket, {
    get(target, prop) {
      if (prop in overrides) return overrides[prop];
      const v = Reflect.get(target, prop);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

async function allPages(path, { admin = false, maxPages = 20 } = {}) {
  const pages = [];
  let after = null;
  for (let i = 0; i < maxPages; i++) {
    const url = after === null ? path : `${path}&after=${encodeURIComponent(after)}`;
    const res = await call(url, { admin });
    assert.equal(res.status, 200, url);
    const body = await res.json();
    pages.push(body);
    if (!body.next) break;
    after = body.next;
  }
  return pages;
}

test("paging resumes exactly after a folder whose name prefixes its neighbours", async () => {
  const fill = Array.from({ length: 198 }, (_, i) => `Projects/A ${pad(i)}/1.jpg`);
  await seed(baseEnv.GALLERY_BUCKET, [...fill, "Projects/Job 1 2/1.jpg", "Projects/Job 1/1.jpg", "Projects/Job 1/2.jpg", "Projects/Job 10/1.jpg"]);
  const pages = await allPages("/api/gallery-api?list=projects");
  assert.equal(pages.length, 2);
  assert.equal(pages[0].next, "Projects/Job 1/");
  assert.deepEqual(pages[1].projects.map((p) => p.prefix), ["Projects/Job 10/"], "Job 10 kept, Job 1 not repeated");
});

test("admin ?all=1 pages across roots, including a root that is itself one gallery", async () => {
  await seed(baseEnv.GALLERY_BUCKET, [
    ...Array.from({ length: 150 }, (_, i) => `Furniture/F ${pad(i)}/1.jpg`),
    "Highlights/a.jpg", "Highlights/b.jpg",
    ...Array.from({ length: 100 }, (_, i) => `Projects/P ${pad(i)}/1.jpg`),
  ]);
  const pages = await allPages("/api/gallery-api?all=1", { admin: true });
  assert.equal(pages.length, 2);
  assert.equal(pages[0].projects.length, 200);
  const prefixes = pages.flatMap((p) => p.projects.map((x) => x.prefix));
  assert.equal(prefixes.length, 251);
  assert.equal(new Set(prefixes).size, 251, "no duplicates");
  assert.ok(prefixes.includes("Highlights/"), "loose-file root listed once as a gallery");
  assert.equal((await call("/api/gallery-api?all=1")).status, 401, "still admin-only");
});

test("paging walks past many loose files in a root to reach its folders", async () => {
  await seed(baseEnv.GALLERY_BUCKET, [
    ...Array.from({ length: 2300 }, (_, i) => `Projects/a${pad(i)}.jpg`),
    "Projects/zz1/1.jpg", "Projects/zz2/1.jpg",
  ]);
  const pages = await allPages("/api/gallery-api?list=projects");
  assert.deepEqual(pages.flatMap((p) => p.projects.map((x) => x.prefix)), ["Projects/zz1/", "Projects/zz2/"]);
});

test("an after token outside the listed root, or malformed, is refused", async () => {
  await seed(baseEnv.GALLERY_BUCKET, ["Projects/Deck/1.jpg", "Furniture/Desk/1.jpg"]);
  for (const after of ["Reviews/data/", "Furniture/Desk/", "Projects/x\u0001", "P", "x".repeat(1100)]) {
    const res = await call(`/api/gallery-api?list=projects&after=${encodeURIComponent(after)}`);
    assert.equal(res.status, 400, JSON.stringify(after.slice(0, 20)));
  }
});

// ===========================================================================
// Reviews: capped or failed enumeration never exposes a non-public review
// ===========================================================================

async function putLegacy(rec) {
  await baseEnv.GALLERY_BUCKET.put(dataKey(rec.id), JSON.stringify(rec));
}

test("a hidden private review never falls back to an approved legacy copy when the private read is capped", async () => {
  await putReview(baseEnv, review("r_a"));
  await putReview(baseEnv, review("r_hidden", "hidden"));
  await putLegacy(review("r_hidden", "approved"));
  await putLegacy(review("r_legacy_only", "approved"));

  for (const cap of [1, 2]) { // mid-private and exactly the private count
    const out = await listReviewsBounded(baseEnv, cap);
    assert.equal(out.truncated, true, `cap ${cap}`);
    const hidden = out.reviews.find((r) => r.id === "r_hidden");
    assert.ok(!hidden || hidden.status === "hidden", `cap ${cap}: no approved stand-in`);
    assert.ok(!out.reviews.some((r) => r.id === "r_legacy_only"), `cap ${cap}: legacy skipped when private incomplete`);
  }
  const full = await listReviewsBounded(baseEnv, 10);
  assert.equal(full.truncated, false);
  assert.equal(full.reviews.find((r) => r.id === "r_hidden").status, "hidden");
  assert.ok(full.reviews.some((r) => r.id === "r_legacy_only"), "legacy-only records still count when complete");
});

test("an unreadable private record suppresses its legacy copy and is reported to admins only", async () => {
  await baseEnv.PRIVATE_BUCKET.put(dataKey("r_broken"), "{not json");
  await putLegacy(review("r_broken", "approved"));
  await putReview(baseEnv, review("r_fine"));

  const pub = await (await call("/api/reviews")).json();
  assert.deepEqual(pub.reviews.map((r) => r.id), ["r_fine"], "withdrawn-or-unknown record not public");
  assert.equal(pub.readErrors, undefined, "no storage details in the public response");
  const summary = await (await call("/api/reviews/summary")).json();
  assert.equal(summary.totalReviews, 1);

  const admin = await (await call("/api/reviews/admin/list", { admin: true })).json();
  assert.equal(admin.readErrors, 1);
  assert.ok(!admin.reviews.some((r) => r.id === "r_broken"));
});

// ===========================================================================
// Rename safety: collisions, interruptions, retries, concurrency, failures
// ===========================================================================

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
async function bytes(key) {
  const o = await baseEnv.GALLERY_BUCKET.get(key);
  return o ? new Uint8Array(await o.arrayBuffer()) : null;
}

test("rename-prefix never overwrites a different file at the destination and reports it", async () => {
  await seed(baseEnv.GALLERY_BUCKET, ["Projects/A/1.jpg", "Projects/A/2.jpg"]);
  await baseEnv.GALLERY_BUCKET.put("Projects/B/1.jpg", PNG_BYTES);

  const rounds = await renameAll({ oldPrefix: "Projects/A/", newPrefix: "Projects/B/" });
  const last = rounds.at(-1);
  assert.equal(last.status, 200);
  assert.equal(last.done, true);
  assert.equal(last.ok, false, "conflict makes the result not ok");
  assert.equal(last.collisions, 1);
  assert.deepEqual(last.collisionKeys, ["Projects/A/1.jpg"]);
  assert.equal(last.moved, 1);
  assert.deepEqual(await bytes("Projects/B/1.jpg"), PNG_BYTES, "destination untouched");
  assert.deepEqual(await keys(baseEnv.GALLERY_BUCKET, "Projects/A/"), ["Projects/A/1.jpg"], "conflicting source kept");

  // The same conflict for an older (non-batched) admin page is a non-2xx answer.
  const legacy = await call("/api/gallery-api/rename-prefix", { method: "POST", admin: true, body: { oldPrefix: "Projects/A/", newPrefix: "Projects/B/" } });
  assert.equal(legacy.status, 409);
  assert.equal((await legacy.json()).collisions, 1);
});

test("rename-prefix after an interrupted earlier attempt reports the identical copy as a conflict and keeps both (H1)", async () => {
  await seed(baseEnv.GALLERY_BUCKET, ["Projects/A/1.jpg", "Projects/A/2.jpg", "Projects/B/1.jpg"]);
  const rounds = await renameAll({ oldPrefix: "Projects/A/", newPrefix: "Projects/B/" });
  const last = rounds.at(-1);
  assert.deepEqual([last.ok, last.moved, last.collisions, last.collisionKeys], [false, 1, 1, ["Projects/A/1.jpg"]]);
  assert.equal("alreadyMoved" in last, false);
  assert.deepEqual(await keys(baseEnv.GALLERY_BUCKET, "Projects/A/"), ["Projects/A/1.jpg"], "the duplicate source is kept");
  assert.deepEqual(await keys(baseEnv.GALLERY_BUCKET, "Projects/B/"), ["Projects/B/1.jpg", "Projects/B/2.jpg"]);
});

test("two concurrent renames of the same folder lose nothing and report no false conflicts", async () => {
  const src = Array.from({ length: 150 }, (_, i) => `Projects/A/${pad(i)}.jpg`);
  await seed(baseEnv.GALLERY_BUCKET, src);
  const [r1, r2] = await Promise.all([
    renameAll({ oldPrefix: "Projects/A/", newPrefix: "Projects/B/" }),
    renameAll({ oldPrefix: "Projects/A/", newPrefix: "Projects/B/" }),
  ]);
  for (const rounds of [r1, r2]) {
    assert.ok(rounds.every((r) => r.status === 200 && r.collisions === 0 && r.failed === 0), JSON.stringify(rounds.at(-1)));
  }
  assert.deepEqual(await keys(baseEnv.GALLERY_BUCKET, "Projects/A/"), []);
  assert.deepEqual(await keys(baseEnv.GALLERY_BUCKET, "Projects/B/"), src.map((k) => k.replace("/A/", "/B/")));
});

test("a concurrent rename and delete-project of the same folder never error or resurrect files", async () => {
  await seed(baseEnv.GALLERY_BUCKET, Array.from({ length: 120 }, (_, i) => `Projects/A/${pad(i)}.jpg`));
  const [renameRounds, del] = await Promise.all([
    renameAll({ oldPrefix: "Projects/A/", newPrefix: "Projects/B/" }),
    call("/api/gallery-api/delete-project", { method: "POST", admin: true, body: { prefix: "Projects/A/", batched: true } }).then((r) => r.json()),
  ]);
  assert.ok(renameRounds.every((r) => r.status === 200 && r.failed === 0 && r.collisions === 0));
  assert.equal(del.ok, true);
  const moved = renameRounds.reduce((n, r) => n + r.moved, 0);
  const inB = (await keys(baseEnv.GALLERY_BUCKET, "Projects/B/")).length;
  assert.deepEqual(await keys(baseEnv.GALLERY_BUCKET, "Projects/A/"), [], "nothing left or recreated in the old folder");
  assert.equal(inB, moved, "every reported move is a real file in the new folder");
  assert.ok(inB + del.deleted >= 120, "every original file was either moved or deleted (a copy may also be deleted)");
});

test("a storage failure on one file is reported, the rest still move, and a retry finishes it", async () => {
  await seed(baseEnv.GALLERY_BUCKET, Array.from({ length: 5 }, (_, i) => `Projects/A/${pad(i)}.jpg`));
  const real = baseEnv.GALLERY_BUCKET;
  const faulty = wrapBucket(real, {
    put: (key, value, opts) => (key === "Projects/B/0003.jpg" ? Promise.reject(new Error("simulated R2 failure")) : real.put(key, value, opts)),
  });
  const rounds = await renameAll({ oldPrefix: "Projects/A/", newPrefix: "Projects/B/" }, { env: makeEnv({ GALLERY_BUCKET: faulty }) });
  const last = rounds.at(-1);
  assert.equal(last.ok, false);
  assert.equal(last.failed, 1);
  assert.deepEqual(last.failedKeys, ["Projects/A/0003.jpg"]);
  assert.equal(last.moved, 4);
  assert.deepEqual(await keys(real, "Projects/A/"), ["Projects/A/0003.jpg"], "failed source kept");

  const retry = (await renameAll({ oldPrefix: "Projects/A/", newPrefix: "Projects/B/" })).at(-1);
  assert.equal(retry.ok, true);
  assert.equal(retry.moved, 1);
  assert.deepEqual(await keys(real, "Projects/A/"), []);
  assert.equal((await keys(real, "Projects/B/")).length, 5);
});

test("a destination created between the check and the write is not overwritten (create-only put)", async () => {
  await seed(baseEnv.GALLERY_BUCKET, ["Projects/A/1.jpg"]);
  await baseEnv.GALLERY_BUCKET.put("Projects/B/1.jpg", PNG_BYTES);
  const real = baseEnv.GALLERY_BUCKET;
  let hidden = true; // the first destination check "misses" the concurrent write
  const racy = wrapBucket(real, {
    head: (key) => (key === "Projects/B/1.jpg" && hidden ? ((hidden = false), Promise.resolve(null)) : real.head(key)),
  });
  const last = (await renameAll({ oldPrefix: "Projects/A/", newPrefix: "Projects/B/" }, { env: makeEnv({ GALLERY_BUCKET: racy }) })).at(-1);
  assert.equal(last.collisions, 1);
  assert.deepEqual(await bytes("Projects/B/1.jpg"), PNG_BYTES);
  assert.deepEqual(await keys(real, "Projects/A/"), ["Projects/A/1.jpg"]);
});

test("an older admin page (no batched flag) gets a non-2xx answer until the rename is really complete", async () => {
  await seed(baseEnv.GALLERY_BUCKET, Array.from({ length: 130 }, (_, i) => `Projects/A/${pad(i)}.jpg`));
  const body = { oldPrefix: "Projects/A/", newPrefix: "Projects/B/" };
  // One request: the Worker walks the batches itself (an old page cannot
  // send a cursor, and moved objects stay listed as tombstones).
  const first = await call("/api/gallery-api/rename-prefix", { method: "POST", admin: true, body });
  assert.equal(first.status, 200);
  const f = await first.json();
  assert.deepEqual([f.ok, f.moved, f.done], [true, 130, true]);
  assert.equal((await keys(baseEnv.GALLERY_BUCKET, "Projects/B/")).length, 130);
  // A conflict still gets a non-2xx answer.
  await seed(baseEnv.GALLERY_BUCKET, ["Projects/C/x.jpg"]);
  await baseEnv.GALLERY_BUCKET.put("Projects/B/x.jpg", PNG_BYTES);
  const clash = await call("/api/gallery-api/rename-prefix", { method: "POST", admin: true, body: { oldPrefix: "Projects/C/", newPrefix: "Projects/B/" } });
  assert.equal(clash.status, 409);
});

test("single-file rename refuses its own name and a different existing file", async () => {
  await seed(baseEnv.GALLERY_BUCKET, ["Projects/A/1.jpg"]);
  await baseEnv.GALLERY_BUCKET.put("Projects/A/2.jpg", PNG_BYTES);
  const post = (b) => call("/api/gallery-api/rename", { method: "POST", admin: true, body: b });
  assert.equal((await post({ oldKey: "Projects/A/1.jpg", newKey: "Projects/A/1.jpg" })).status, 400);
  assert.deepEqual(await keys(baseEnv.GALLERY_BUCKET, "Projects/A/"), ["Projects/A/1.jpg", "Projects/A/2.jpg"], "self-rename kept the file");
  assert.equal((await post({ oldKey: "Projects/A/1.jpg", newKey: "Projects/A/2.jpg" })).status, 409);
  assert.deepEqual(await bytes("Projects/A/2.jpg"), PNG_BYTES, "existing file untouched");
  assert.equal((await post({ oldKey: "Projects/A/1.jpg", newKey: "Projects/A/3.jpg" })).status, 200);
  assert.deepEqual(await keys(baseEnv.GALLERY_BUCKET, "Projects/A/"), ["Projects/A/2.jpg", "Projects/A/3.jpg"]);
  assert.equal((await post({ oldKey: "Projects/A/9.jpg", newKey: "Projects/A/8.jpg" })).status, 404);
});

// ===========================================================================
// Delete safety
// ===========================================================================

test("an older admin page (no batched flag) gets a non-2xx answer until the delete is complete", async () => {
  await seed(baseEnv.GALLERY_BUCKET, Array.from({ length: 1001 }, (_, i) => `Projects/Old/${pad(i)}.jpg`));
  // One request: the Worker walks up to 25 batches of 200 itself.
  const first = await call("/api/gallery-api/delete-project", { method: "POST", admin: true, body: { prefix: "Projects/Old/" } });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ok: true, deleted: 1001, changed: 0, done: true });
  assert.deepEqual(await keys(baseEnv.GALLERY_BUCKET, "Projects/Old/"), []);
});

test("a failed bulk delete reports nothing deleted, keeps the files and can be retried", async () => {
  await seed(baseEnv.GALLERY_BUCKET, ["Projects/Old/1.jpg", "Projects/Old/2.jpg"]);
  const faulty = wrapBucket(baseEnv.GALLERY_BUCKET, { put: () => Promise.reject(new Error("simulated R2 failure")) });
  const res = await call("/api/gallery-api/delete-project", { method: "POST", admin: true, env: makeEnv({ GALLERY_BUCKET: faulty }), body: { prefix: "Projects/Old/", batched: true } });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { ok: false, deleted: 0, done: false, error: "Delete failed" });
  assert.equal((await keys(baseEnv.GALLERY_BUCKET, "Projects/Old/")).length, 2);
  const retry = await call("/api/gallery-api/delete-project", { method: "POST", admin: true, body: { prefix: "Projects/Old/", batched: true } });
  assert.deepEqual(await retry.json(), { ok: true, deleted: 2, changed: 0, done: true });
});

test("two concurrent batched deletes of one folder both finish cleanly", async () => {
  await seed(baseEnv.GALLERY_BUCKET, Array.from({ length: 1500 }, (_, i) => `Projects/Old/${pad(i)}.jpg`));
  const loop = async () => {
    const rounds = await deleteAll("Projects/Old/", { maxRounds: 20 });
    assert.ok(rounds.every((r) => r.status === 200 && r.ok === true), "no false conflicts");
    if (!rounds.at(-1).done) throw new Error("did not finish");
  };
  await Promise.all([loop(), loop()]);
  assert.deepEqual(await keys(baseEnv.GALLERY_BUCKET, "Projects/Old/"), []);
});
