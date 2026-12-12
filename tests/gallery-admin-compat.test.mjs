// Compatibility between site and Gallery Worker versions, in both deploy
// orders, for the paged project lists and the batched folder operations.
// The Worker side of the matrix (new Worker + old page) is covered in
// workers/kilcon-gallery-worker/test/resource-bounds.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fetchGalleryListPages, MAX_GALLERY_LIST_PAGES } from "../src/lib/gallery-pages.js";
import { postBatched, describeBatch } from "../src/lib/admin-batch.js";

const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const BASE = "https://kilcon.work/api/gallery-api?list=projects";
const pick = (j) => j.projects;

// ---------------------------------------------------------------------------
// Paged lists (fetchGalleryListPages)
// ---------------------------------------------------------------------------

test("lists: an older Worker (no next) is one complete page", async () => {
  const urls = [];
  const out = await fetchGalleryListPages(async (u) => (urls.push(u), jsonRes({ projects: [{ slug: "a" }, { slug: "b" }] })), BASE, pick);
  assert.deepEqual(out, { items: [{ slug: "a" }, { slug: "b" }], ok: true, complete: true, pages: 1 });
  assert.equal(new URL(urls[0]).searchParams.get("after"), null);
});

test("lists: a new Worker's pages are followed with ?after=<next>", async () => {
  const urls = [];
  const pages = [
    { projects: [{ slug: "a" }], truncated: true, next: "Projects/A/" },
    { projects: [{ slug: "b" }], truncated: true, next: "Projects/B/" },
    { projects: [{ slug: "c" }] },
  ];
  const out = await fetchGalleryListPages(async (u) => (urls.push(u), jsonRes(pages[urls.length - 1])), BASE, pick);
  assert.deepEqual(out.items.map((x) => x.slug), ["a", "b", "c"]);
  assert.equal(out.complete, true);
  assert.deepEqual(urls.map((u) => new URL(u).searchParams.get("after")), [null, "Projects/A/", "Projects/B/"]);
  assert.ok(urls.every((u) => new URL(u).searchParams.get("list") === "projects"));
});

test("lists: a failed later page keeps the loaded items but is marked incomplete", async () => {
  let n = 0;
  const out = await fetchGalleryListPages(async () => (++n === 1 ? jsonRes({ projects: [{ slug: "a" }], next: "Projects/A/" }) : jsonRes({ error: "x" }, 500)), BASE, pick);
  assert.deepEqual(out, { items: [{ slug: "a" }], ok: true, complete: false, pages: 1 });
});

test("lists: a failed first page, non-JSON or a thrown fetch is not ok", async () => {
  for (const f of [
    async () => jsonRes({ error: "x" }, 500),
    async () => new Response("<html>", { headers: { "content-type": "text/html" } }),
    async () => null,
    async () => { throw new Error("network"); },
  ]) {
    const out = await fetchGalleryListPages(f, BASE, pick);
    assert.equal(out.ok, false);
    assert.equal(out.complete, false);
    assert.deepEqual(out.items, []);
  }
});

test("lists: a repeated next or the page cap stops the walk and is reported", async () => {
  const same = await fetchGalleryListPages(async () => jsonRes({ projects: [{ slug: "a" }], next: "Projects/A/" }), BASE, pick);
  assert.equal(same.complete, false);
  assert.equal(same.pages, 2);
  let i = 0;
  const capped = await fetchGalleryListPages(async () => jsonRes({ projects: [{ slug: `s${i}` }], next: `Projects/${i++}/` }), BASE, pick);
  assert.equal(capped.complete, false);
  assert.equal(capped.pages, MAX_GALLERY_LIST_PAGES);
  assert.equal(capped.items.length, MAX_GALLERY_LIST_PAGES);
});

// ---------------------------------------------------------------------------
// Batched folder operations (postBatched)
// ---------------------------------------------------------------------------

function scripted(responses) {
  const bodies = [];
  const fn = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    const r = responses[bodies.length - 1];
    if (r instanceof Error) throw r;
    return r;
  };
  return { fn, bodies };
}

test("batch: an older Worker answers once (no done) and that is the whole operation", async () => {
  const rename = scripted([jsonRes({ ok: true, moved: 7 })]);
  const r = await postBatched(rename.fn, "/api/gallery-api/rename-prefix", { oldPrefix: "Projects/A/", newPrefix: "Projects/B/" });
  assert.equal(r.ok, true);
  assert.equal(r.complete, true);
  assert.equal(r.moved, 7);
  assert.equal(rename.bodies.length, 1);
  assert.equal(rename.bodies[0].batched, true, "flag is harmless to an older Worker");

  const del = scripted([jsonRes({ ok: true, deleted: 3 })]);
  const d = await postBatched(del.fn, "/api/gallery-api/delete-project", { prefix: "Projects/A/" });
  assert.deepEqual([d.ok, d.complete, d.deleted], [true, true, 3]);
});

test("batch: a new Worker's batches are repeated with startAfter and totalled", async () => {
  const s = scripted([
    jsonRes({ ok: true, moved: 100, skipped: 1, done: false, next: "Projects/A/0099.jpg" }),
    jsonRes({ ok: false, moved: 40, collisions: 2, done: false, next: "Projects/A/0199.jpg" }),
    jsonRes({ ok: true, moved: 5, done: true }),
  ]);
  const r = await postBatched(s.fn, "/x", { oldPrefix: "Projects/A/", newPrefix: "Projects/B/" });
  assert.deepEqual(s.bodies.map((b) => b.startAfter), [undefined, "Projects/A/0099.jpg", "Projects/A/0199.jpg"]);
  assert.equal(r.complete, true);
  assert.equal(r.ok, false, "a conflict in any batch makes the whole result not ok");
  assert.deepEqual([r.moved, r.collisions, r.skipped], [145, 2, 1]);
  assert.match(describeBatch("rename", r), /145 file\(s\) moved; 2 name conflict\(s\) left in place \(nothing was overwritten\); 1 non-image/);
});

test("batch: delete repeats the same request until done", async () => {
  const s = scripted([jsonRes({ ok: true, deleted: 1000, done: false }), jsonRes({ ok: true, deleted: 5, done: true })]);
  const r = await postBatched(s.fn, "/x", { prefix: "Projects/A/" });
  assert.deepEqual([r.ok, r.complete, r.deleted, s.bodies.length], [true, true, 1005, 2]);
  assert.ok(s.bodies.every((b) => b.startAfter === undefined));
});

test("batch: a server error, a 409 or a network error mid-way is reported with the work already done", async () => {
  const mid = scripted([jsonRes({ ok: true, moved: 100, done: false, next: "k" }), jsonRes({ ok: false, deleted: 0, done: false, error: "Rename prefix failed." }, 500)]);
  const r = await postBatched(mid.fn, "/x", {});
  assert.deepEqual([r.ok, r.complete, r.moved, r.error], [false, false, 100, "Rename prefix failed."]);
  assert.match(describeBatch("rename", r), /100 file\(s\) moved; stopped early \(Rename prefix failed\.\); run it again to continue/);

  const net = scripted([jsonRes({ ok: true, deleted: 1000, done: false }), new Error("offline")]);
  const n = await postBatched(net.fn, "/x", {});
  assert.deepEqual([n.ok, n.complete, n.deleted, n.error], [false, false, 1000, "Network error"]);
});

test("batch: the round cap stops a runaway loop and reports it", async () => {
  const r = await postBatched(async () => jsonRes({ ok: true, moved: 1, done: false, next: "k" }), "/x", {}, 3);
  assert.deepEqual([r.ok, r.complete, r.moved, r.rounds], [false, false, 3, 3]);
});

// ---------------------------------------------------------------------------
// Pages use the helpers
// ---------------------------------------------------------------------------

const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");

test("public list pages, the sitemap and admin pages follow paged lists", async () => {
  for (const p of [
    "src/pages/projects/index.astro", "src/pages/services/furniture/index.astro",
    "src/pages/services/new-construction/index.astro", "src/pages/services/remodels/index.astro",
    "src/pages/apparel/index.astro", "src/pages/apparel/[slug].astro", "src/pages/projects/[slug].astro",
    "src/pages/sitemap.xml.ts", "src/pages/admin/manage-script.ts", "src/pages/admin/upload-script.ts",
  ]) {
    assert.match(await read(p), /fetchGalleryListPages\(/, p);
  }
  // A project page may only 404 when the whole list loaded.
  assert.match(await read("src/pages/projects/[slug].astro"), /listOk = pages\.complete;/);
});

test("admin pages say when a list or an operation is partial", async () => {
  const manage = await read("src/pages/admin/manage-script.ts");
  assert.match(manage, /postBatchedRequest\(/);
  assert.match(manage, /Folder rename incomplete: \$\{describeBatch\("rename", result\)\}/);
  assert.match(manage, /Delete incomplete/);
  assert.match(manage, /Loaded the first \$\{allProjects\.length\} folders only/);
  assert.match(manage, /res\.status === 409/);
  const reviews = await read("src/pages/admin/reviews-script.ts");
  assert.match(reviews, /data\.truncated/);
  assert.match(reviews, /data\.readErrors/);
});
