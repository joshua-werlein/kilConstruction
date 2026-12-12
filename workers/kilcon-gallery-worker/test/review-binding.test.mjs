// Regression tests for the 2026-12-06 independent review, finding KIL-2:
// with PRIVATE_BUCKET unbound, review reads fell back to stale public
// (legacy) records, so a review hidden or withdrawn in the private bucket
// could be listed and its photo served again. The private bucket is the
// authority for visibility; without it every review read now fails closed.
import { test } from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import { getReview, listReviewsBounded, listReviews, photoResponse, deleteReview, dataKey } from "../src/reviewPrivacy.js";
import { memoryBucket } from "./memoryBucket.mjs";
import { JPEG } from "./imageFixtures.mjs";

const SITE = "https://kilcon.work";
const ADMIN_SECRET = "test-admin-secret";
const ID = "r_legacy_1";
const PHOTO = `Reviews/photos/${ID}/deck.jpg`;

const record = (status) => ({
  id: ID, status, rating: 5, name: "Pat Example", projectType: "Decks", text: "Great work",
  createdAt: "2026-01-01T00:00:00.000Z", photoKey: PHOTO,
});

// The public bucket still holds an old "approved" copy and its photo.
async function legacyBucket() {
  const mem = memoryBucket();
  await mem.bucket.put(dataKey(ID), JSON.stringify(record("approved")), { httpMetadata: { contentType: "application/json" } });
  await mem.seed(PHOTO, JPEG);
  return mem;
}

function envWith(gallery, priv) {
  return {
    GALLERY_BUCKET: gallery.bucket,
    PRIVATE_BUCKET: priv ? priv.bucket : undefined,
    ADMIN_SECRET,
    SESSION_VERSION: "3",
    BUCKET_BASE_URL: "https://images.kilcon.work",
    FB_INTEGRATION_ENABLED: "false",
    READ_LIMITER: { limit: async () => ({ success: true }) },
    WRITE_LIMITER: { limit: async () => ({ success: true }) },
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

async function get(env, path, { admin = false } = {}) {
  const headers = admin ? { Cookie: await adminCookie() } : {};
  const res = await worker.fetch(new Request(`${SITE}${path}`, { headers }), env, { waitUntil() {}, passThroughOnException() {} });
  const text = await res.text();
  return { status: res.status, text, type: res.headers.get("content-type") || "" };
}

test("missing PRIVATE_BUCKET: public list, summary and photo fail closed; the stale approval never shows", async () => {
  const env = envWith(await legacyBucket(), null);
  for (const path of ["/api/reviews", "/api/reviews/summary", `/api/reviews/photo?id=${ID}`]) {
    const r = await get(env, path);
    assert.ok(r.status >= 500, `${path} → ${r.status}`);
    assert.doesNotMatch(r.text, /Pat|Great work|r_legacy_1/, `${path} leaks nothing`);
    assert.ok(!r.type.startsWith("image/"), `${path} serves no image`);
  }
});

test("missing PRIVATE_BUCKET: admin list and admin photo view fail closed too", async () => {
  const env = envWith(await legacyBucket(), null);
  assert.equal((await get(env, "/api/reviews/admin/list", { admin: true })).status, 500);
  const photo = await get(env, `/api/reviews/photo?id=${ID}`, { admin: true });
  assert.ok(photo.status >= 500 && !photo.type.startsWith("image/"));
});

test("missing PRIVATE_BUCKET: every review read and delete helper throws instead of using the public copy", async () => {
  const gallery = await legacyBucket();
  const env = envWith(gallery, null);
  await assert.rejects(getReview(env, ID), /PRIVATE_BUCKET/);
  await assert.rejects(listReviewsBounded(env), /PRIVATE_BUCKET/);
  await assert.rejects(listReviews(env), /PRIVATE_BUCKET/);
  await assert.rejects(photoResponse(env, PHOTO), /PRIVATE_BUCKET/);
  await assert.rejects(deleteReview(env, ID), /PRIVATE_BUCKET/);
  assert.ok(gallery.bytes(dataKey(ID)), "a refused delete changes nothing");
});

test("with PRIVATE_BUCKET bound, a private withdrawal still overrides the stale public approval", async () => {
  const gallery = await legacyBucket();
  const priv = memoryBucket();
  await priv.bucket.put(dataKey(ID), JSON.stringify(record("hidden")));
  const env = envWith(gallery, priv);
  const list = JSON.parse((await get(env, "/api/reviews")).text);
  assert.deepEqual([list.total, list.reviews.length], [0, 0]);
  assert.equal(JSON.parse((await get(env, "/api/reviews/summary")).text).totalReviews, 0);
  assert.equal((await get(env, `/api/reviews/photo?id=${ID}`)).status, 404);
});

test("with PRIVATE_BUCKET bound and no private copy yet, the unmigrated legacy record still works", async () => {
  const env = envWith(await legacyBucket(), memoryBucket());
  const list = JSON.parse((await get(env, "/api/reviews")).text);
  assert.equal(list.total, 1, "legacy fallback is kept for records not yet migrated");
  const photo = await get(env, `/api/reviews/photo?id=${ID}`);
  assert.equal(photo.status, 200);
});
