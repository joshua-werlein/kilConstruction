// Deterministic in-memory R2 bucket for interleaving tests. Implements the
// subset the Gallery Worker uses (head/get/put/delete/list), with R2's rules
// that matter here: etag is the MD5 of the bytes (identical bytes, identical
// etag), conditional put evaluated against the stored version when the put
// commits (onlyIf as R2Conditional {etagMatches, etagDoesNotMatch,
// uploadedBefore, uploadedAfter} or Headers If-Match / If-None-Match /
// If-Unmodified-Since); a failed condition returns null and stores nothing.
// Upload times strictly increase (one ms per write) by default. R2 does not
// promise unique upload times, so memoryBucket({ sameTime: true }) stamps
// every write with the same millisecond (2026-12-08 review, H2).
// delete takes one key or an array, list is lexicographic with prefix,
// startAfter, limit and cursor.
//
// pause(method, key) stops the next matching call *before* it touches storage
// and returns { reached, release }, so a test can run other work at exactly
// that point and then let the call continue.
import { createHash } from "node:crypto";

const md5 = (bytes) => createHash("md5").update(bytes).digest("hex");

// R2 precondition check against the stored object o (undefined when absent).
// Mirrors Miniflare's _testR2Conditional (HTTP precondition rules): a passing
// etagMatches makes uploadedBefore irrelevant, a failing etagDoesNotMatch
// makes uploadedAfter irrelevant, and Headers dates are compared in seconds.
export function conditionHolds(onlyIf, o) {
  if (!onlyIf) return true;
  let c = onlyIf;
  let seconds = false;
  if (onlyIf instanceof Headers) {
    const d = (h) => (onlyIf.get(h) ? new Date(onlyIf.get(h)) : undefined);
    c = { etagMatches: onlyIf.get("If-Match") ?? undefined, etagDoesNotMatch: onlyIf.get("If-None-Match") ?? undefined,
      uploadedBefore: d("If-Unmodified-Since"), uploadedAfter: d("If-Modified-Since") };
    seconds = true;
  }
  if (!o) return c.etagMatches === undefined && c.uploadedAfter === undefined;
  const bare = (t) => String(t).replace(/^W\//, "").replace(/"/g, "");
  const has = (list, etag) => String(list).split(",").map((t) => t.trim()).some((t) => t === "*" || bare(t) === etag);
  const trunc = (ms) => (seconds ? Math.floor(ms / 1000) * 1000 : ms);
  const last = trunc(o.uploaded.getTime());
  const ifMatch = c.etagMatches === undefined || has(c.etagMatches, o.etag);
  const ifNoneMatch = c.etagDoesNotMatch === undefined || !has(c.etagDoesNotMatch, o.etag);
  const ifModifiedSince = c.uploadedAfter === undefined || trunc(new Date(c.uploadedAfter).getTime()) < last ||
    (c.etagDoesNotMatch !== undefined && ifNoneMatch);
  const ifUnmodifiedSince = c.uploadedBefore === undefined || last < trunc(new Date(c.uploadedBefore).getTime()) ||
    (c.etagMatches !== undefined && ifMatch);
  return ifMatch && ifNoneMatch && ifModifiedSince && ifUnmodifiedSince;
}

async function toBytes(value) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value && typeof value.arrayBuffer === "function") return new Uint8Array(await value.arrayBuffer());
  if (value && typeof value.getReader === "function") return new Uint8Array(await new Response(value).arrayBuffer());
  throw new Error("unsupported body");
}

export function memoryBucket({ sameTime = false } = {}) {
  const store = new Map();
  let clock = Date.now();
  const pauses = [];
  const calls = [];

  const meta = (key, o) => ({ key, size: o.bytes.length, etag: o.etag, httpEtag: `"${o.etag}"`,
    uploaded: o.uploaded, httpMetadata: { ...o.httpMetadata }, customMetadata: { ...o.customMetadata } });

  async function gate(method, key) {
    calls.push(`${method} ${key}`);
    const i = pauses.findIndex((p) => p.method === method && p.match(key));
    if (i < 0) return;
    const [p] = pauses.splice(i, 1);
    p.hit();
    await p.wait;
  }

  const bucket = {
    async head(key) {
      await gate("head", key);
      const o = store.get(key);
      return o ? meta(key, o) : null;
    },
    async get(key) {
      await gate("get", key);
      const o = store.get(key);
      if (!o) return null;
      const bytes = o.bytes;
      return { ...meta(key, o), body: new Response(bytes).body,
        arrayBuffer: async () => bytes.slice().buffer, text: async () => new TextDecoder().decode(bytes) };
    },
    async put(key, value, opts = {}) {
      await gate("put", key);
      const bytes = await toBytes(value);
      // Evaluated at commit, after the body has been read, like R2.
      if (!conditionHolds(opts.onlyIf, store.get(key))) return null;
      const o = { bytes, etag: md5(bytes), uploaded: new Date(sameTime ? clock : ++clock), httpMetadata: opts.httpMetadata || {}, customMetadata: opts.customMetadata || {} };
      store.set(key, o);
      return meta(key, o);
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      await gate("delete", list.join(","));
      for (const k of list) store.delete(k);
    },
    async list({ prefix = "", limit = 1000, startAfter, cursor, delimiter } = {}) {
      await gate("list", prefix);
      const after = cursor ?? startAfter;
      const all = [...store.keys()].filter((k) => k.startsWith(prefix) && (after === undefined || k > after)).sort();
      if (delimiter) {
        // Keys directly under prefix, plus one entry per sub-"folder".
        const objects = [];
        const prefixes = new Set();
        for (const k of all) {
          const i = k.indexOf(delimiter, prefix.length);
          if (i < 0) objects.push(meta(k, store.get(k)));
          else prefixes.add(k.slice(0, i + delimiter.length));
        }
        return { objects: objects.slice(0, limit), truncated: false, delimitedPrefixes: [...prefixes] };
      }
      const page = all.slice(0, limit);
      const truncated = all.length > page.length;
      return { objects: page.map((k) => meta(k, store.get(k))), truncated,
        cursor: truncated ? page[page.length - 1] : undefined, delimitedPrefixes: [] };
    },
  };

  return {
    bucket,
    calls,
    /** Bytes stored at key (or null). */
    bytes: (key) => (store.has(key) ? store.get(key).bytes : null),
    keys: (prefix = "") => [...store.keys()].filter((k) => k.startsWith(prefix)).sort(),
    /** Keys holding bytes (tombstones excluded), i.e. what readers show. */
    live: (prefix = "") => [...store.keys()].filter((k) => k.startsWith(prefix) && store.get(k).bytes.length > 0).sort(),
    /** Bytes at key if it is live, else null (absent or tombstone). */
    liveBytes: (key) => (store.has(key) && store.get(key).bytes.length > 0 ? store.get(key).bytes : null),
    deletes: () => calls.filter((c) => c.startsWith("delete ")),
    seed: (key, bytes, contentType = "image/jpeg") =>
      bucket.put(key, bytes, { httpMetadata: { contentType } }),
    pause(method, key) {
      const match = typeof key === "function" ? key : (k) => k === key;
      let hit, release;
      const reached = new Promise((r) => (hit = r));
      const wait = new Promise((r) => (release = r));
      pauses.push({ method, match, hit, wait });
      return { reached, release };
    },
  };
}
