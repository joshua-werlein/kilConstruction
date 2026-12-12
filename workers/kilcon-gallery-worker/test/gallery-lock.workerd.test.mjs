// The Gallery Worker's mutation lock in the real runtime: Wrangler's
// unstable_startWorker runs workers/kilcon-gallery-worker/wrangler.toml
// (GALLERY_LOCK Durable Object binding and its SQLite migration included) in
// workerd, with local in-memory R2/D1 in a temporary directory. Exercises the
// real Durable Object RPC path: uploads streamed into the object
// (FixedLengthStream), batched rename and delete, and concurrent uploads during
// a folder rename. No network, no production resources.
//
// Sandboxed runs: set WRANGLER_LOG_PATH and WRANGLER_REGISTRY_PATH to a
// writable directory (see docs/security-remediation-2026-12-06.md).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { JPEG, JPEG_EXIF } from "./imageFixtures.mjs";

const CONFIG = fileURLToPath(new URL("../wrangler.toml", import.meta.url));
const ADMIN_SECRET = "workerd-test-admin-secret";
const OLD = JPEG;
const NEW = JPEG_EXIF;

let worker;
let persist;

before(async () => {
  assert.notEqual(OLD.length, NEW.length, "fixtures are told apart by size");
  persist = mkdtempSync(join(tmpdir(), "kil-gallery-lock-"));
  worker = await unstable_startWorker({
    config: CONFIG,
    bindings: {
      ADMIN_SECRET: { type: "plain_text", value: ADMIN_SECRET },
      FB_INTEGRATION_ENABLED: { type: "plain_text", value: "false" },
    },
    dev: { server: { port: 0 }, inspector: false, persist, logLevel: "none" },
  });
  await worker.ready;
});

after(async () => {
  await worker?.dispose();
  if (persist) rmSync(persist, { recursive: true, force: true });
});

async function adminCookie() {
  const now = Math.floor(Date.now() / 1000);
  const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const payloadB64 = b64u(new TextEncoder().encode(JSON.stringify({ iat: now, exp: now + 600, ver: "3" })));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(ADMIN_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64)));
  return `admin_auth=${payloadB64}.${b64u(sig)}`;
}

async function api(path, { method = "GET", body } = {}) {
  const headers = { Cookie: await adminCookie() };
  let payload = body;
  if (body instanceof FormData) {
    // Encode here: the dev-server fetch does not carry the multipart header.
    const encoded = new Request("http://encode.invalid/", { method: "POST", body });
    headers["Content-Type"] = encoded.headers.get("content-type");
    payload = await encoded.arrayBuffer();
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await worker.fetch(`http://127.0.0.1/api/gallery-api/${path}`, { method, headers, body: payload });
  return { status: res.status, body: await res.json() };
}

function form(entries) {
  const f = new FormData();
  for (const [key, bytes] of entries) f.append(key, new File([bytes], key.split("/").pop(), { type: "image/jpeg" }));
  return f;
}
const upload = (entries) => api("upload", { method: "POST", body: form(entries) });

/** key -> size for every image under prefix (follows the list cursor). */
async function sizes(prefix) {
  const out = new Map();
  let cursor = null;
  do {
    const q = new URLSearchParams({ prefix });
    if (cursor) q.set("cursor", cursor);
    const r = await api(`list-images?${q}`);
    assert.equal(r.status, 200);
    for (const o of r.body.objects) out.set(o.key, o.size);
    cursor = r.body.cursor || null;
  } while (cursor);
  return out;
}

async function renameAll(oldPrefix, newPrefix) {
  const rounds = [];
  let startAfter;
  for (let i = 0; i < 20; i++) {
    const r = await api("rename-prefix", { method: "POST", body: { oldPrefix, newPrefix, batched: true, startAfter } });
    rounds.push(r);
    if (r.status !== 200 || r.body.done) break;
    startAfter = r.body.next;
  }
  return rounds;
}

const pad = (n) => String(n).padStart(3, "0");

test("workerd: uploads stream through the Durable Object and land with the right bytes", async () => {
  const r = await upload([["Projects/W1/a.jpg", OLD], ["Projects/W1/b.jpg", NEW]]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.uploaded, 2);
  assert.deepEqual([...(await sizes("Projects/W1/"))], [["Projects/W1/a.jpg", OLD.length], ["Projects/W1/b.jpg", NEW.length]]);
});

test("workerd: single rename and a conflicting rename through the Durable Object", async () => {
  await upload([["Projects/W2/a.jpg", OLD], ["Projects/W2/b.jpg", NEW]]);
  assert.equal((await api("rename", { method: "POST", body: { oldKey: "Projects/W2/a.jpg", newKey: "Projects/W2/c.jpg" } })).status, 200);
  const clash = await api("rename", { method: "POST", body: { oldKey: "Projects/W2/b.jpg", newKey: "Projects/W2/c.jpg" } });
  assert.equal(clash.status, 409);
  assert.deepEqual([...(await sizes("Projects/W2/"))], [["Projects/W2/b.jpg", NEW.length], ["Projects/W2/c.jpg", OLD.length]]);
});

test("workerd: uploads racing a batched folder rename are refused (write-once names) and nothing is lost", async () => {
  const n = 120; // more than one rename batch (100)
  for (let i = 0; i < n; i += 40) {
    await upload(Array.from({ length: Math.min(40, n - i) }, (_, j) => [`Projects/W3/${pad(i + j)}.jpg`, OLD]));
  }
  const replaced = Array.from({ length: 12 }, (_, i) => pad(i * 10));
  const [rounds, ...uploads] = await Promise.all([
    renameAll("Projects/W3/", "Projects/W4/"),
    ...replaced.map((k) => upload([[`Projects/W3/${k}.jpg`, NEW]])),
  ]);
  assert.ok(rounds.every((r) => r.status === 200 && r.body.failed === 0 && r.body.collisions === 0), JSON.stringify(rounds.at(-1)?.body));
  // Each racing upload found its name live ("exists") or moved away ("retired").
  for (const u of uploads) {
    assert.equal(u.status, 409);
    assert.ok(["exists", "retired"].includes(u.body.rejected?.[0]?.reason), JSON.stringify(u.body));
  }
  const a = await sizes("Projects/W3/");
  const b = await sizes("Projects/W4/");
  assert.equal(a.size, 0, "every photo left the old folder");
  for (let i = 0; i < n; i++) assert.equal(b.get(`Projects/W4/${pad(i)}.jpg`), OLD.length, `${pad(i)} moved`);
});

test("workerd: folder capacity is reserved in the Durable Object's SQLite storage and enforced at the cap", async () => {
  // 900 = FOLDER_OBJECT_LIMIT; uploads of 50 per request (MAX_GALLERY_UPLOAD_FILES).
  for (let i = 0; i < 900; i += 50) {
    const r = await upload(Array.from({ length: 50 }, (_, j) => [`Projects/Cap/${pad(i + j)}.jpg`, OLD]));
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  }
  const over = await upload([["Projects/Cap/extra.jpg", OLD]]);
  assert.equal(over.status, 409);
  assert.deepEqual(over.body.rejected.map((x) => x.reason), ["folder-full"]);
  // A delete leaves a tombstone, which keeps its slot.
  assert.equal((await api("delete", { method: "POST", body: { key: "Projects/Cap/0000.jpg" } })).status, 200);
  assert.equal((await upload([["Projects/Cap/extra2.jpg", OLD]])).status, 409);
  // Other folders and root-level files are separate units.
  assert.equal((await upload([["Projects/CapOther/a.jpg", OLD]])).status, 200);
  assert.equal((await upload([["Remodels/root-a.jpg", OLD]])).status, 200);
});

test("workerd: batched delete-project empties a folder through the Durable Object", async () => {
  await upload(Array.from({ length: 30 }, (_, i) => [`Projects/W5/${pad(i)}.jpg`, OLD]));
  const r = await api("delete-project", { method: "POST", body: { prefix: "Projects/W5/", batched: true } });
  assert.deepEqual([r.status, r.body.ok, r.body.deleted, r.body.done], [200, true, 30, true]);
  assert.equal((await sizes("Projects/W5/")).size, 0);
});
