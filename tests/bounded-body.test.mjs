// RS-1 class check: request bodies are bounded before parsing (admin login
// form, admin JSON), including chunked bodies without a Content-Length.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  readBoundedBytes, readBoundedForm, readBoundedJson, LOGIN_FORM_MAX_BYTES, ADMIN_JSON_MAX_BYTES,
} from "../src/lib/bounded-body.js";

const URL_ = "https://kilcon.work/admin";

function endless(chunkSize = 4096) {
  const state = { pulled: 0 };
  const chunk = new Uint8Array(chunkSize).fill(120);
  const stream = new ReadableStream({ pull(c) { state.pulled += chunkSize; c.enqueue(chunk); } });
  return { stream, state };
}

test("a declared Content-Length over the limit is refused without reading", async () => {
  let read = false;
  const body = new ReadableStream({ pull(c) { read = true; c.close(); } }, { highWaterMark: 0 });
  // Node's Request drops a hand-set Content-Length, so use a request-shaped stub
  // (the Workers runtime exposes the client's declared length).
  const req = { headers: new Headers({ "content-length": String(LOGIN_FORM_MAX_BYTES + 1) }), body };
  assert.equal(await readBoundedBytes(req, LOGIN_FORM_MAX_BYTES), null);
  assert.equal(read, false);
});

test("an invalid Content-Length is refused", async () => {
  const req = { headers: new Headers({ "content-length": "12abc" }), body: new Response("a=1").body };
  assert.equal(await readBoundedBytes(req, LOGIN_FORM_MAX_BYTES), null);
});

test("a chunked body is cut off just past the limit", async () => {
  const { stream, state } = endless();
  const req = new Request(URL_, { method: "POST", body: stream, duplex: "half" });
  assert.equal(req.headers.get("content-length"), null);
  assert.equal(await readBoundedBytes(req, LOGIN_FORM_MAX_BYTES), null);
  assert.ok(state.pulled <= LOGIN_FORM_MAX_BYTES + 3 * 4096, `pulled ${state.pulled}`);
});

test("normal login form and admin JSON bodies still parse", async () => {
  const form = await readBoundedForm(new Request(URL_, {
    method: "POST",
    body: new URLSearchParams({ username: "owner", password: "pw" }),
  }), LOGIN_FORM_MAX_BYTES);
  assert.equal(form.get("username"), "owner");
  assert.equal(form.get("password"), "pw");

  const json = await readBoundedJson(new Request(URL_, {
    method: "POST", body: JSON.stringify({ variants: [{ size: "M", stock: 2 }] }), headers: { "content-type": "application/json" },
  }), ADMIN_JSON_MAX_BYTES);
  assert.deepEqual(json, { variants: [{ size: "M", stock: 2 }] });

  await assert.rejects(readBoundedJson(new Request(URL_, { method: "POST", body: "{bad" }), ADMIN_JSON_MAX_BYTES));
});

test("the admin login and variants endpoints use the bounded readers", async () => {
  const login = await readFile(new URL("../src/pages/admin.astro", import.meta.url), "utf8");
  assert.match(login, /readBoundedForm\(Astro\.request, LOGIN_FORM_MAX_BYTES\)/);
  assert.doesNotMatch(login, /Astro\.request\.formData\(\)/);
  const variants = await readFile(new URL("../src/pages/api/admin/apparel/variants.save.ts", import.meta.url), "utf8");
  assert.match(variants, /readBoundedJson\(request, ADMIN_JSON_MAX_BYTES\)/);
  assert.doesNotMatch(variants, /request\.json\(\)/);
});

test("the Manage Images client follows batched folder operations and paged lists", async () => {
  const src = await readFile(new URL("../src/pages/admin/manage-script.ts", import.meta.url), "utf8");
  assert.match(src, /postBatched\("rename-prefix"/);
  assert.match(src, /postBatched\("delete-project"/);
  assert.match(src, /from "\.\.\/\.\.\/lib\/admin-batch\.js"/);
  assert.match(src, /params\.set\("cursor", cursor\)/);
});
