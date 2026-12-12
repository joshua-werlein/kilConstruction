// Admin gallery writes (upload, delete, delete-project, rename, rename-prefix)
// to the admin folders in GALLERY_BUCKET.
//
// Problem (KIL-1): R2 has no conditional DELETE and no atomic move. A rename is
// read -> copy -> remove source; if a newer upload replaces the source in
// between, an unconditional DELETE removes the newer upload.
//
// The first fix serialized every write in one Durable Object. That is not
// enough on its own: Cloudflare documents that a Durable Object "may be
// replaced in the event of a network partition or a software update", and that
// in-flight requests of the old instance "are allowed to finish if they do not
// access a Durable Object's storage". R2 calls are not storage, so an old
// instance's rename can still send its DELETE after the replacement instance
// has accepted a newer upload (the 2026-12-07 independent review reproduced
// exactly this). No delay or lease closes that window, because nothing
// documents how late an already-sent R2 request may land.
//
// So correctness no longer depends on the lock. It rests on one rule:
//
//   Every admin key is WRITE-ONCE: absent -> one live version -> tombstone.
//
// Each admin write is a conditional PUT that R2 evaluates against the committed
// state of the key at the moment it commits (documented for conditional
// writes):
//   - create:  If-None-Match: *   uploads and rename copies. Refused if the key
//              exists in any form, live or tombstone.
//   - remove:  etagMatches: E      writes a 0-byte tombstone over the live
//              version whose etag is E.
// Because a key holds at most one live version in its whole life, the etag
// of that version identifies it: no later version can carry the same etag,
// because no later live version can exist. This does NOT depend on upload
// times. An earlier candidate (51b443bf) matched versions by upload time and
// assumed it was unique; R2 does not promise that (2026-12-08 review, H2).
// Tombstones all share one etag (MD5 of nothing), but nothing ever writes
// over a tombstone, so that is never used as a version identity.
//
// Consequences (deliberate, fail closed):
//   - An upload never replaces an existing photo: same name -> 409 "exists".
//   - A deleted or renamed-away name stays retired until the owner purges its
//     tombstone (docs/gallery-tombstone-maintenance.md): upload or rename onto
//     it -> 409 "retired".
//   - A rename onto any existing destination, even with identical bytes, is
//     refused and the source is kept. The earlier "already copied" shortcut
//     let two opposite renames remove both copies (2026-12-08 review, H1).
//     A rename interrupted after its copy therefore leaves two live copies
//     and a retry reports a name conflict; nothing is lost.
// The admin path never issues an R2 DELETE. A stale operation from any
// instance, at any delay, can only tombstone the exact live version it read,
// and only create keys that have never existed. Uploads reject empty files,
// so no live image is 0 bytes and readers skip tombstones (isLiveObject).
//
// Gallery folders are capped at FOLDER_OBJECT_LIMIT stored objects, live plus
// tombstones, so tombstones can never push live photos past the readers'
// one-page list ceilings (MAX_PROJECT_ITEMS and the preview scan in index.js).
// The cap is a durable reservation, not a count read before writing (2026-12-08
// write-once review: reads raced across overlapping instances). See
// FolderCapacity below.
//
// The Durable Object still orders admin writes (fewer refused writes in normal
// use) and keeps the GALLERY_LOCK binding and migration that the rollback
// build depends on. Per-key safety never relies on it; folder capacity relies
// only on its durable storage (one instance at a time), not on its ordering.
//
// Other writers never touch these keys: Facebook writes only Facebook/ and the
// legacy review cleanup only Reviews/, neither of which is an admin root.
// Writes made outside the Worker (R2 dashboard, wrangler r2 object) are not
// conditional and break the write-once rule; avoid them, and follow the
// maintenance procedure for any tombstone purge.

import { DurableObject } from "cloudflare:workers";
import { IMAGE_EXT, sanitizeKey, sanitizePrefix, isLiveObject, galleryFolder, isRootUnit, FOLDER_OBJECT_LIMIT } from "./gallery-keys.js";

export { FOLDER_OBJECT_LIMIT };

export const LOCK_NAME = "gallery-bucket";
// Rename-prefix: objects moved per request (one list, then per object
// head + head + get + put + put, plus one head when the source tombstone is
// refused, plus one capacity-initialization list the first time a folder is
// used): at most 1 + 1 + 6 x 100 calls.
export const RENAME_PREFIX_BATCH = 100;
// Delete-project: one list page plus one conditional tombstone PUT per object
// (and one head when it is refused): at most 1 + 2 x 200 calls.
export const DELETE_PROJECT_BATCH = 200;
export const MAX_REPORTED_KEYS = 20;

export const TOMBSTONE_HTTP_METADATA = Object.freeze({
  contentType: "text/plain; charset=utf-8",
  cacheControl: "no-store",
});

/** Create-only: R2 refuses the put (returns null) if the key exists in any form. */
export const createOnly = () => new Headers({ "If-None-Match": "*" });

/**
 * Only the live version `obj` (from head/get/list). Sound because a key has at
 * most one live version in its life (write-once); never used on a tombstone.
 */
export function liveVersionCondition(obj) {
  if (!isLiveObject(obj) || typeof obj.etag !== "string" || !obj.etag) {
    throw new Error("live object version unavailable");
  }
  return { etagMatches: obj.etag };
}

/** Replaces exactly live version `current` of key with a tombstone; null if it changed. */
export async function tombstone(bucket, key, current) {
  return bucket.put(key, new Uint8Array(0), {
    httpMetadata: { ...TOMBSTONE_HTTP_METADATA },
    customMetadata: { tombstone: "1" },
    onlyIf: liveVersionCondition(current),
  });
}

/**
 * Tombstones live version `current`. "removed" if this call did it, "gone" if
 * the write was refused because the key is already a tombstone (a concurrent
 * removal), "changed" if a different live object is there (kept; only possible
 * if something outside the Worker broke the write-once rule).
 */
async function removeVersion(bucket, key, current) {
  if (await tombstone(bucket, key, current)) return "removed";
  return isLiveObject(await bucket.head(key)) ? "changed" : "gone";
}

// Bump to re-count every folder from R2 on next use. Only during a fenced
// maintenance window (docs/gallery-tombstone-maintenance.md): a re-count
// cannot see creates still in flight.
export const CAPACITY_EPOCH = 1;

/** Stored objects already in a gallery unit (bounded: at most one list page). */
async function countStored(bucket, folder) {
  const page = await bucket.list(isRootUnit(folder)
    ? { prefix: folder, delimiter: "/", limit: 1000 }
    : { prefix: folder, limit: 1000 });
  return page.truncated ? 1000 : (page.objects || []).length;
}

/**
 * Durable per-folder slot reservations in the GalleryMutationLock's SQLite
 * storage. `used` = objects present when the folder was first counted + every
 * create reserved since. A slot is returned only when R2 definitely refused the
 * create (put returned null) or no create was sent; a create whose outcome is
 * unknown (put threw) keeps its slot. So `used` never undercounts the folder,
 * and `used <= FOLDER_OBJECT_LIMIT` bounds it.
 *
 * Why this holds across instance replacement: a Durable Object's storage is
 * used by one instance at a time; once replaced, the old instance's storage
 * calls fail, so it cannot reserve and therefore cannot create. Reservations it
 * made before replacement are already durable. Each check-and-reserve is one
 * synchronous transaction, so nothing interleaves inside it.
 */
export class FolderCapacity {
  #storage;
  #bucket;
  #ready = false;

  constructor(storage, bucket) {
    this.#storage = storage;
    this.#bucket = bucket;
  }

  #sql() {
    const sql = this.#storage?.sql;
    if (!sql || typeof this.#storage.transactionSync !== "function") throw new Error("capacity storage unavailable");
    if (!this.#ready) {
      sql.exec("CREATE TABLE IF NOT EXISTS gallery_capacity (folder TEXT PRIMARY KEY, used INTEGER NOT NULL)");
      this.#ready = true;
    }
    return sql;
  }

  #used(sql, id) {
    const rows = sql.exec("SELECT used FROM gallery_capacity WHERE folder = ?", id).toArray();
    return rows.length ? Number(rows[0].used) : null;
  }

  #set(sql, id, used) {
    sql.exec("INSERT INTO gallery_capacity (folder, used) VALUES (?, ?) ON CONFLICT(folder) DO UPDATE SET used = excluded.used", id, used);
  }

  /** Reserves one slot for a create at `key`; false if its folder is full. Throws if storage is unavailable. */
  async take(key) {
    const folder = galleryFolder(key);
    if (!folder) throw new Error("no gallery folder for key");
    const id = `${CAPACITY_EPOCH}:${folder}`;
    let initial = null;
    if (this.#used(this.#sql(), id) === null) initial = await countStored(this.#bucket, folder);
    return this.#storage.transactionSync(() => {
      const sql = this.#sql();
      let used = this.#used(sql, id);
      if (used === null) {
        if (initial === null) throw new Error("capacity row vanished");
        used = initial;
      }
      if (used + 1 > FOLDER_OBJECT_LIMIT) {
        this.#set(sql, id, used);
        return false;
      }
      this.#set(sql, id, used + 1);
      return true;
    });
  }

  /** Returns a slot after a definite refusal. Never throws (keeping it is the safe side). */
  giveBack(key) {
    try {
      const id = `${CAPACITY_EPOCH}:${galleryFolder(key)}`;
      this.#storage.transactionSync(() => {
        const sql = this.#sql();
        const used = this.#used(sql, id);
        if (used !== null && used > 0) this.#set(sql, id, used - 1);
      });
    } catch { /* keep the reservation */ }
  }
}

function requireCapacity(capacity) {
  if (!capacity || typeof capacity.take !== "function" || typeof capacity.giveBack !== "function") {
    throw new Error("folder capacity is required for creates");
  }
  return capacity;
}

async function discard(body) {
  try { await body?.cancel?.(); } catch { /* already consumed */ }
}

/**
 * Moves one object. Safe without the lock and against stale or repeated calls.
 * Outcomes:
 *   "moved"       copied to newKey (create-only), then the copied source
 *                 version tombstoned (or already removed by another call)
 *   "collision"   a live object is at newKey (even identical bytes); nothing
 *                 changes
 *   "retired"     newKey is a tombstone (a deleted or moved-away name);
 *                 nothing changes
 *   "folder-full" the destination folder is at FOLDER_OBJECT_LIMIT
 *   "missing"     no live source (already moved or removed)
 *   "changed"     the source changed while it was being moved; it is kept
 * Throws on R2 errors. Every intermediate state keeps a live copy of the
 * source: an interruption after the copy leaves both copies live.
 */
export async function moveObject(bucket, oldKey, newKey, capacity) {
  requireCapacity(capacity);
  const src = await bucket.head(oldKey);
  if (!isLiveObject(src)) return "missing";
  const dst = await bucket.head(newKey);
  if (dst) return isLiveObject(dst) ? "collision" : "retired";
  const got = await bucket.get(oldKey);
  if (!got || !got.body) return "missing";
  if (!isLiveObject(got) || got.etag !== src.etag || got.size !== src.size) {
    await discard(got.body);
    return isLiveObject(got) ? "changed" : "missing";
  }
  // Reserve the destination slot before sending the create.
  let reserved;
  try {
    reserved = await capacity.take(newKey);
  } catch (err) {
    await discard(got.body);
    throw err;
  }
  if (!reserved) {
    await discard(got.body);
    return "folder-full";
  }
  // Create-only: nothing that landed at newKey since the HEAD is overwritten.
  // If the put throws, its outcome is unknown and the slot stays reserved.
  const written = await bucket.put(newKey, got.body, { httpMetadata: got.httpMetadata, onlyIf: createOnly() });
  if (!written) {
    capacity.giveBack(newKey);
    return "collision";
  }
  if (written.size !== src.size) throw new Error(`size mismatch copying ${oldKey}`);
  // Remove only the live version that was copied.
  const removed = await removeVersion(bucket, oldKey, src);
  return removed === "changed" ? "changed" : "moved";
}

/**
 * Upload: create only. "stored", "exists" (a live photo has this name),
 * "retired" (the name was deleted or renamed away) or "folder-full".
 */
export async function storeObject(bucket, key, body, contentType, capacity) {
  let outcome;
  try {
    requireCapacity(capacity);
    const current = await bucket.head(key);
    outcome = current ? (isLiveObject(current) ? "exists" : "retired") : null;
    if (!outcome && !(await capacity.take(key))) outcome = "folder-full";
  } catch (err) {
    await discard(body);
    throw err;
  }
  if (outcome) {
    await discard(body);
    return outcome;
  }
  // If the put throws, its outcome is unknown and the slot stays reserved.
  const written = await bucket.put(key, body, { httpMetadata: { contentType }, onlyIf: createOnly() });
  if (written) return "stored";
  capacity.giveBack(key);
  const now = await bucket.head(key);
  return now && !isLiveObject(now) ? "retired" : "exists";
}

/** Delete one object: tombstone the current live version. */
export async function removeObject(bucket, key) {
  const current = await bucket.head(key);
  if (!isLiveObject(current)) return "missing";
  const r = await removeVersion(bucket, key, current);
  return r === "gone" ? "missing" : r;
}

/**
 * One bounded rename-prefix batch. Retired (tombstoned) destination names
 * count as collisions. When the destination folder is full the batch stops
 * there with folderFull (and done, so callers stop); files already moved stay
 * moved and the rest stay in the old folder.
 */
export async function renamePrefixBatch(bucket, oldPrefix, newPrefix, startAfter, capacity) {
  requireCapacity(capacity);
  const page = await bucket.list({ prefix: oldPrefix, limit: RENAME_PREFIX_BATCH, startAfter });
  const objects = page.objects || [];
  const r = { moved: 0, missing: 0, skipped: 0, collisions: [], failed: [] };
  let folderFull = false;
  for (const obj of objects) {
    if (!isLiveObject(obj)) continue; // tombstone: nothing to move
    const oldKey = obj.key;
    if (!IMAGE_EXT.test(oldKey)) { r.skipped++; continue; }
    const newKey = sanitizeKey(newPrefix + oldKey.slice(oldPrefix.length));
    if (!newKey) { r.failed.push(oldKey); continue; }
    try {
      const outcome = await moveObject(bucket, oldKey, newKey, capacity);
      if (outcome === "folder-full") { folderFull = true; break; }
      if (outcome === "moved") r.moved++;
      else if (outcome === "missing") r.missing++;
      else if (outcome === "collision" || outcome === "retired") r.collisions.push(oldKey);
      else r.failed.push(oldKey);
    } catch (err) {
      console.error("[rename-prefix] move failed", oldKey, err?.message || err);
      r.failed.push(oldKey);
    }
  }
  const done = folderFull || !(page.truncated && objects.length);
  const result = {
    ok: !folderFull && r.collisions.length === 0 && r.failed.length === 0,
    moved: r.moved,
    missing: r.missing,
    skipped: r.skipped,
    collisions: r.collisions.length,
    failed: r.failed.length,
    collisionKeys: r.collisions.slice(0, MAX_REPORTED_KEYS),
    failedKeys: r.failed.slice(0, MAX_REPORTED_KEYS),
    done,
  };
  if (folderFull) result.folderFull = true;
  if (!done) result.next = objects[objects.length - 1].key;
  return result;
}

/**
 * One bounded delete-project batch: tombstones each live object at the version
 * the listing returned. An object replaced since the listing is kept and
 * counted in `changed`. Tombstones stay listed, so batches resume with
 * startAfter = next.
 */
export async function deletePrefixBatch(bucket, prefix, startAfter) {
  const res = await bucket.list({ prefix, limit: DELETE_PROJECT_BATCH, startAfter });
  const objects = res.objects || [];
  let deleted = 0;
  const changed = [];
  for (const obj of objects) {
    if (!isLiveObject(obj)) continue;
    const r = await removeVersion(bucket, obj.key, obj);
    if (r === "removed") deleted++;
    else if (r === "changed") changed.push(obj.key);
  }
  const truncated = !!res.truncated && objects.length > 0;
  const out = { deleted, changed: changed.length, changedKeys: changed.slice(0, MAX_REPORTED_KEYS), truncated };
  if (truncated) out.next = objects[objects.length - 1].key;
  return out;
}

// R2 needs a known length for a streamed body. In workerd a FixedLengthStream
// supplies it without buffering; elsewhere (Node tests) the body is buffered.
async function sizedBody(stream, size) {
  if (typeof FixedLengthStream === "function") {
    const fixed = new FixedLengthStream(size);
    stream.pipeTo(fixed.writable).catch(() => {});
    return fixed.readable;
  }
  return await new Response(stream).arrayBuffer();
}

const isFolder = (p) => typeof p === "string" && p.endsWith("/") && sanitizePrefix(p) + "/" === p;
const isKey = (k) => typeof k === "string" && sanitizeKey(k) === k;
const validCursor = (c, prefix) => c === undefined || (typeof c === "string" && c.length <= 1024 && c.startsWith(prefix));

export class GalleryMutationLock extends DurableObject {
  #tail = Promise.resolve();
  #capacity = null;

  // FIFO ordering within one instance. An optimization only: see the header.
  #exclusive(fn) {
    const run = this.#tail.then(fn);
    this.#tail = run.then(() => {}, () => {});
    return run;
  }

  #bucket() {
    const b = this.env.GALLERY_BUCKET;
    if (!b) throw new Error("GALLERY_BUCKET binding is not configured");
    return b;
  }

  #folderCapacity() {
    this.#capacity ??= new FolderCapacity(this.ctx?.storage, this.#bucket());
    return this.#capacity;
  }

  // The Worker validates first; these checks keep the object safe on its own.

  async upload(key, stream, size, contentType) {
    if (!isKey(key) || !Number.isSafeInteger(size) || size <= 0 || typeof contentType !== "string") {
      throw new Error("invalid upload");
    }
    return this.#exclusive(async () => storeObject(this.#bucket(), key, await sizedBody(stream, size), contentType, this.#folderCapacity()));
  }

  async remove(key) {
    if (!isKey(key)) throw new Error("invalid key");
    return this.#exclusive(() => removeObject(this.#bucket(), key));
  }

  async move(oldKey, newKey) {
    if (!isKey(oldKey) || !isKey(newKey) || oldKey === newKey) throw new Error("invalid keys");
    return this.#exclusive(() => moveObject(this.#bucket(), oldKey, newKey, this.#folderCapacity()));
  }

  async renameBatch(oldPrefix, newPrefix, startAfter) {
    if (!isFolder(oldPrefix) || !isFolder(newPrefix) || !validCursor(startAfter, oldPrefix)) {
      throw new Error("invalid prefixes");
    }
    return this.#exclusive(() => renamePrefixBatch(this.#bucket(), oldPrefix, newPrefix, startAfter, this.#folderCapacity()));
  }

  async deleteBatch(prefix, startAfter) {
    if (!isFolder(prefix) || !validCursor(startAfter, prefix)) throw new Error("invalid prefix");
    return this.#exclusive(() => deletePrefixBatch(this.#bucket(), prefix, startAfter));
  }
}

/** The lock stub, or null when the binding is missing (callers fail closed). */
export function galleryLock(env) {
  const ns = env?.GALLERY_LOCK;
  if (!ns || typeof ns.idFromName !== "function") return null;
  return ns.get(ns.idFromName(LOCK_NAME));
}
