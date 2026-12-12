// The R2 conditional-write checks (r2-conditional-check/check.js) against
// Miniflare's R2, plus the safety rails of the owner's real-R2 procedure.
// Local only: no network, no production resources.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlatformProxy, unstable_startWorker } from "wrangler";

import { runConditionalChecks, CHECK_ROOT } from "../r2-conditional-check/check.js";

const CONFIG = fileURLToPath(new URL("../r2-conditional-check/wrangler.toml", import.meta.url));
let proxy;

before(async () => {
  proxy = await getPlatformProxy({ configPath: CONFIG, persist: false });
});
after(async () => { await proxy?.dispose(); });

test("Miniflare R2 enforces every condition the Gallery Worker relies on", async () => {
  const out = await runConditionalChecks(proxy.env.CHECK_BUCKET, "local");
  const failed = out.results.filter((r) => !r.pass);
  assert.deepEqual(failed, [], JSON.stringify(failed));
  assert.ok(out.results.filter((r) => !r.name.startsWith("info:")).length >= 17);
  assert.deepEqual(out.cleanup, { objectsLeft: 0 });
  assert.ok(out.versions.length >= 8 && out.versions.every((v) => v.etag && v.uploaded), "versions and upload times recorded");
  const left = await proxy.env.CHECK_BUCKET.list({ prefix: CHECK_ROOT });
  assert.equal(left.objects.length, 0, "the run removes its own objects");
});

test("the check refuses a bucket holding anything outside its own prefix (a production bucket)", async () => {
  const b = proxy.env.CHECK_BUCKET;
  await b.put("Projects/A/x.jpg", "not a test object");
  try {
    await assert.rejects(runConditionalChecks(b, "refuse"), /refusing to run/);
    assert.deepEqual((await b.list()).objects.map((o) => o.key), ["Projects/A/x.jpg"], "nothing written or deleted");
  } finally {
    await b.delete("Projects/A/x.jpg");
  }
});

test("the check Worker in workerd (local R2) holds request bodies and passes every check", async () => {
  const persist = mkdtempSync(join(tmpdir(), "kil-r2-check-"));
  const w = await unstable_startWorker({ config: CONFIG, dev: { server: { port: 0 }, inspector: false, persist, logLevel: "none" } });
  try {
    await w.ready;
    const res = await w.fetch("http://127.0.0.1/run", { method: "POST" });
    const out = await res.json();
    assert.equal(res.status, 200, JSON.stringify(out.results?.filter((r) => !r.pass) ?? out));
    assert.equal(out.pass, true);
    const held = out.results.filter((r) => r.name.startsWith("held "));
    assert.equal(held.length, 2);
    assert.ok(held.every((r) => r.pass && r.detail.startsWith("held=true")), JSON.stringify(held));
    assert.deepEqual(out.cleanup, { objectsLeft: 0 });
  } finally {
    await w.dispose();
    rmSync(persist, { recursive: true, force: true });
  }
});

test("the check refuses a truncated inventory: a foreign key on the second list page is not missed", async () => {
  const b = proxy.env.CHECK_BUCKET;
  const ours = Array.from({ length: 1000 }, (_, i) => `${CHECK_ROOT}fill/${String(i).padStart(4, "0")}`);
  for (let i = 0; i < ours.length; i += 50) await Promise.all(ours.slice(i, i + 50).map((key) => b.put(key, "x")));
  await b.put("z-real-data.jpg", "not a test object"); // sorts after every CHECK_ROOT key
  try {
    const first = await b.list({ limit: 1000 });
    assert.ok(first.truncated && first.objects.every((o) => o.key.startsWith(CHECK_ROOT)), "page one looks clean");
    await assert.rejects(runConditionalChecks(b, "page-two"), /refusing to run/);
    assert.equal((await b.head("z-real-data.jpg"))?.size, 17, "the foreign object is untouched");
  } finally {
    for (let i = 0; i < ours.length; i += 500) await b.delete(ours.slice(i, i + 500));
    await b.delete("z-real-data.jpg");
  }
  assert.equal((await b.list()).objects.length, 0);
});

test("the check Worker's config binds only the dedicated test bucket and has no public entry point", async () => {
  const toml = await readFile(CONFIG, "utf8");
  const buckets = [...toml.matchAll(/^\s*bucket_name\s*=\s*"([^"]+)"/gm)].map((m) => m[1]);
  assert.deepEqual(buckets, ["kilcon-r2-conditional-test"]);
  assert.doesNotMatch(toml, /kilcon-gallery"|kilcon-private"/);
  assert.match(toml, /^workers_dev\s*=\s*false/m);
  assert.match(toml, /^preview_urls\s*=\s*false/m);
  assert.doesNotMatch(toml, /\[\[routes\]\]|^route\s*=|durable_objects|d1_databases/m);
});

test("the production Gallery bundle does not include the check module", async () => {
  const src = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /r2-conditional-check/);
});
