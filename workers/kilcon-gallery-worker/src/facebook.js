// --- Facebook Page webhook + automatic gallery publishing ----------------
//
//   GET  /api/gallery-api/facebook/webhook   Meta verification challenge
//   POST /api/gallery-api/facebook/webhook   X-Hub-Signature-256 verified; each
//        Page `feed` change goes into the D1 inbox and the request returns 200.
//   Processing runs afterwards (ctx.waitUntil + cron sweeper) and only when
//   FB_AUTO_IMPORT === "true".
//   POST /api/gallery-api/facebook/backfill  admin-only historical import.
//   /api/gallery-api/facebook/admin/*        admin controls (see handleFacebookAdmin).
//
// Storage model
//   PRIVATE_BUCKET  Facebook/<photoId>.<ext>   master copy, never public
//   GALLERY_BUCKET  Facebook/<photoId>.<ext>   public copy, exists only while
//                                              the photo is visible
//   D1              projects, posts, photos, admin decisions (source of truth)
//
// Visibility = photo imported AND photo not hidden AND project not hidden.
// reconcilePhoto() makes the public copy match that rule, so hidden photos are
// not reachable on images.kilcon.work. Masters are never deleted, and nothing
// outside the Facebook/ prefix is ever written or deleted by this module.
//
// Secrets (never logged): FB_APP_SECRET, FB_VERIFY_TOKEN, FB_PAGE_ACCESS_TOKEN

import { classifyAlbum, albumCollectionKind } from './facebook-album-matching.js';
import { reviewGate, handleReviewAdmin, webhookReviewMode } from './facebook-review.js';
import { initialDiscovery, validateDiscovery, discoveryBatch, DISCOVERY_POST_FIELDS } from './facebook-discovery.js';
import { parseControlTags, stripControlTags } from './facebook-hashtags.js';
import { timingSafeEqualBytes, timingSafeEqualStrings } from './timing-safe.js';

export const FACEBOOK_PREFIX = "Facebook/";
export const RECENT_SLUG = "recent-project-updates";
const RECENT_NAME = "Recent Project Updates";

const MAX_BODY_BYTES = 512 * 1024;
const MAX_PAYLOAD_CHARS = 16 * 1024;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_ATTEMPTS = 5;
const MAX_BACKFILL_POSTS = 10;
const WAITUNTIL_BATCH = 5;
const CRON_BATCH = 10;
// Outbound fetches per invocation (Graph + image downloads). Stays under the
// Workers Free plan limit of 50 subrequests.
const FETCH_BUDGET = 40;
const PUBLIC_CACHE_CONTROL = "public, max-age=3600";

const ID_RE = /^[0-9_]{1,64}$/;
const GRAPH_VERSION_RE = /^v\d{1,3}\.\d{1,2}$/;
const ALLOWED_IMAGE_HOST = /(^|\.)(fbcdn\.net|facebook\.com)$/i;
const EXT_BY_TYPE = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

// Public categories a Facebook project may appear in, and the R2 roots whose
// manually uploaded folders count as existing projects.
const FB_CATEGORIES = ["projects", "new-construction", "remodels", "furniture"];
const MANUAL_PROJECT_ROOTS = ["Projects/", "New Construction/", "Remodels/", "Furniture/"];

const POST_FIELDS =
  "id,message,created_time,permalink_url,from," +
  "attachments{type,target,subattachments.limit(100){type,target}}";
const PHOTO_FIELDS = "id,images,created_time,name,link,from,album{id,name}";

const GENERIC_ALBUM_RE =
  /^(timeline photos|mobile uploads|profile pictures|cover photos|untitled album|instagram photos|photos from .*)$/i;
const COMPLETION_RE =
  /\b(completed?|finished|finish(ed)? up|wrapped up|all done|final (reveal|result|product)s?|before (and|&) after|project complete)\b/i;
// Words too generic to identify a specific project by themselves.
const GENERIC_WORDS = new Set([
  "the", "and", "a", "an", "of", "for", "new", "project", "projects", "build", "job",
  "deck", "decks", "kitchen", "kitchens", "bath", "bathroom", "bathrooms", "remodel",
  "remodels", "construction", "furniture", "cabinet", "cabinets", "house", "home",
  "garage", "addition", "porch", "roof", "basement", "epoxy", "custom",
]);

const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

// Content confirmed deleted/unpublished on Facebook is hidden at once and
// permanently deleted after FB_REMOVED_RETENTION_DAYS (1-30; the privacy
// policy promises at most 30) unless the post comes back on Facebook first.
const DEFAULT_REMOVED_RETENTION_DAYS = 30;
const MAX_REMOVED_RETENTION_DAYS = 30;
// Purge work per invocation: each photo is ~10 R2/D1 operations, which keeps
// a run well under the Workers per-invocation limits. The rest waits an hour.
const PURGE_BATCH = 50;
// Processed inbox rows are dropped after this long (Meta retries for 36 h).
const EVENT_RETENTION_DAYS = 30;
const REMOVABLE_ITEMS = ["photo", "status", "post"];

// --- small helpers --------------------------------------------------------

const encoder = new TextEncoder();

function text(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

async function sha256Hex(input) {
  const data = typeof input === "string" ? encoder.encode(input) : input;
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
}

async function hmacSha256(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes));
}

// Deterministic JSON so retried deliveries hash identically.
function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

function cleanId(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw);
  return ID_RE.test(s) ? s : null;
}

function cleanShort(raw, max = 32) {
  if (typeof raw !== "string") return null;
  return raw.slice(0, max);
}

function slugify(name) {
  return (
    String(name || "")
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "project"
  );
}

function normalizeWords(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Graph returns "2026-10-01T12:00:00+0000"; store ISO-8601 UTC.
function toIso(fbTime) {
  if (typeof fbTime !== "string") return null;
  const d = new Date(fbTime.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function firstLine(s, max = 140) {
  const line = String(s || "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) || "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

// Strip anything that looks like a Meta access token before logging/storing.
export function redact(message, env) {
  let s = String(message ?? "");
  const token = env?.FB_PAGE_ACCESS_TOKEN;
  if (token) s = s.split(token).join("[redacted]");
  const secret = env?.FB_APP_SECRET;
  if (secret) s = s.split(secret).join("[redacted]");
  s = s.replace(/EAA[A-Za-z0-9]{10,}/g, "[redacted]");
  s = s.replace(/(access_token|appsecret_proof)=[^&\s]+/gi, "$1=[redacted]");
  return s.slice(0, 500);
}

function configuredPageId(env) {
  return cleanId(env.FB_PAGE_ID);
}

export function removedRetentionDays(env) {
  const n = Math.floor(Number(env.FB_REMOVED_RETENTION_DAYS));
  if (!Number.isFinite(n) || n < 1) return DEFAULT_REMOVED_RETENTION_DAYS;
  return Math.min(n, MAX_REMOVED_RETENTION_DAYS);
}

export function autoImportEnabled(env) {
  return env.FB_AUTO_IMPORT === "true";
}

class BudgetExhausted extends Error {
  constructor() {
    super("Fetch budget exhausted; will resume");
    this.name = "BudgetExhausted";
  }
}

function newBudget(n = FETCH_BUDGET) {
  return {
    remaining: n,
    take() {
      if (this.remaining <= 0) throw new BudgetExhausted();
      this.remaining--;
    },
  };
}

async function setState(db, key, value) {
  await db
    .prepare(
      `INSERT INTO facebook_sync_state (key, value, updated_at) VALUES (?, ?, ${NOW_SQL})
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .bind(key, value)
    .run();
}

async function getState(db, key) {
  const row = await db.prepare(`SELECT value FROM facebook_sync_state WHERE key = ?`).bind(key).first();
  return row ? row.value : null;
}

// --- signature verification -------------------------------------------

export async function verifyMetaSignature(rawBytes, header, appSecret) {
  if (!appSecret) return false;
  const m = /^sha256=([0-9a-f]{64})$/i.exec(String(header || "").trim());
  if (!m) return false;
  const expected = await hmacSha256(appSecret, rawBytes);
  return timingSafeEqualBytes(expected, hexToBytes(m[1].toLowerCase()));
}

// --- webhook entry point ----------------------------------------------

export async function handleFacebookWebhook(request, env, ctx) {
  if (request.method === "GET") return handleVerification(request, env);
  if (request.method === "POST") return handleNotification(request, env, ctx);
  return text("Method not allowed", 405);
}

async function handleVerification(request, env) {
  if (!env.FB_VERIFY_TOKEN) {
    console.error("[facebook] FB_VERIFY_TOKEN is not configured");
    return text("Not configured", 500);
  }

  const params = new URL(request.url).searchParams;
  const mode = params.get("hub.mode");
  const token = params.get("hub.verify_token");
  const challenge = params.get("hub.challenge") || "";

  const tokenOk = await timingSafeEqualStrings(token, env.FB_VERIFY_TOKEN);
  if (mode === "subscribe" && tokenOk && /^[A-Za-z0-9_.-]{1,512}$/.test(challenge)) {
    return text(challenge, 200);
  }

  console.warn("[facebook] webhook verification rejected");
  return text("Forbidden", 403);
}

async function handleNotification(request, env, ctx) {
  if (!env.FB_APP_SECRET) {
    console.error("[facebook] FB_APP_SECRET is not configured");
    return text("Not configured", 500);
  }

  const declared = Number(request.headers.get("Content-Length") || "0");
  if (declared > MAX_BODY_BYTES) return text("Payload too large", 413);

  const raw = new Uint8Array(await request.arrayBuffer());
  if (raw.byteLength > MAX_BODY_BYTES) return text("Payload too large", 413);

  const sigOk = await verifyMetaSignature(
    raw,
    request.headers.get("X-Hub-Signature-256"),
    env.FB_APP_SECRET
  );
  if (!sigOk) {
    console.warn("[facebook] invalid webhook signature");
    return text("Invalid signature", 401);
  }

  let body;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return text("Bad JSON", 400);
  }

  if (body?.object !== "page") return text("Ignored", 200);

  const events = await extractFeedEvents(body, env);
  if (!events.length) return text("EVENT_RECEIVED", 200);

  if (!env.DB) {
    // Non-2xx makes Meta redeliver once the binding is fixed.
    console.error("[facebook] Missing DB binding");
    return text("Not configured", 500);
  }

  const inserted = await recordEvents(env.DB, events);
  await setState(env.DB, "last_event_received_at", new Date().toISOString());
  console.log("[facebook] webhook received", { changes: events.length, inserted });

  const auto = autoImportEnabled(env);
  const removals = events.some((e) => e.verb === "remove" || e.verb === "hide");
  if (inserted > 0 && (auto || removals) && ctx?.waitUntil) {
    ctx.waitUntil(
      processPendingEvents(env, { limit: WAITUNTIL_BATCH, removalsOnly: !auto }).catch((e) =>
        console.error("[facebook] background processing error:", redact(e?.message || e, env))
      )
    );
  }

  return text("EVENT_RECEIVED", 200);
}

// Feed items that can carry Page photos. Everything else (comments,
// reactions, shares, ...) is dropped before it is stored.
const FEED_ITEMS = ["photo", "status", "post", "album", "photo-album"];

// Only the fields processing needs: no message text, names or links, so the
// inbox never holds visitors' (or anyone's) personal content.
function minimalPayload(value) {
  const out = {};
  for (const k of ["item", "verb", "post_id", "photo_id", "published", "created_time"]) {
    if (value[k] !== undefined && (typeof value[k] !== "object" || value[k] === null)) out[k] = value[k];
  }
  const fromId = cleanId(value?.from?.id);
  if (fromId) out.from = { id: fromId };
  if (Array.isArray(value.photo_ids)) out.photo_ids = value.photo_ids.map(cleanId).filter(Boolean).slice(0, 100);
  return out;
}

export async function extractFeedEvents(body, env) {
  const pageFilter = configuredPageId(env);
  const out = [];
  const entries = Array.isArray(body?.entry) ? body.entry.slice(0, 100) : [];

  for (const entry of entries) {
    const pageId = cleanId(entry?.id);
    if (!pageId) continue;
    if (pageFilter && pageId !== pageFilter) continue;

    const changes = Array.isArray(entry?.changes) ? entry.changes.slice(0, 100) : [];
    for (const change of changes) {
      if (change?.field !== "feed") continue;
      const value = change.value && typeof change.value === "object" ? change.value : null;
      if (!value) continue;
      if (!FEED_ITEMS.includes(value.item)) continue;
      // Visitor posts arrive on the same feed; they are never stored.
      const fromId = cleanId(value?.from?.id);
      if (fromId && fromId !== pageId) continue;

      // Dedupe on the full change (two different edits must both be kept);
      // store only the minimal fields.
      const full = stableStringify(value);
      const payload = stableStringify(minimalPayload(value));
      if (full.length > MAX_PAYLOAD_CHARS) {
        console.warn("[facebook] dropping oversized change payload");
        continue;
      }

      out.push({
        dedupeKey: await sha256Hex(`${pageId}|feed|${full}`),
        pageId,
        field: "feed",
        item: cleanShort(value.item),
        verb: cleanShort(value.verb),
        postId: cleanId(value.post_id),
        photoId: cleanId(value.photo_id),
        payload,
      });
    }
  }

  return out;
}

async function recordEvents(db, events) {
  const stmts = events.map((e) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO facebook_webhook_events
           (dedupe_key, page_id, field, item, verb, post_id, photo_id, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(e.dedupeKey, e.pageId, e.field, e.item, e.verb, e.postId, e.photoId, e.payload)
  );
  const results = await db.batch(stmts);
  return results.reduce((n, r) => n + (r?.meta?.changes || 0), 0);
}

// --- event processing ---------------------------------------------------

// removalsOnly: with FB_AUTO_IMPORT off, remove/hide events are still acted
// on (they only ever take content down); imports wait for the switch.
export async function processPendingEvents(env, { limit = CRON_BATCH, removalsOnly = false, budget = newBudget() } = {}) {
  const db = env.DB;
  if (!db) throw new Error("Missing DB binding");

  const { results = [] } = await db
    .prepare(
      `SELECT id, page_id, item, verb, post_id, photo_id, payload, attempts, discovery_state
         FROM facebook_webhook_events
        WHERE status IN ('pending','retry') AND attempts < ?
          ${removalsOnly ? "AND verb IN ('remove','hide')" : ""}
        ORDER BY id
        LIMIT ?`
    )
    .bind(MAX_ATTEMPTS, limit)
    .all();

  const summary = { processed: 0, done: 0, ignored: 0, retry: 0, failed: 0, deferred: 0 };
  for (const row of results) {
    // Leave the rest for the next run rather than starting an event we can't finish.
    if (budget.remaining < 3) {
      summary.deferred++;
      continue;
    }

    // Claim the row so waitUntil and cron never process the same event twice.
    const claim = await db
      .prepare(
        `UPDATE facebook_webhook_events
            SET status = 'processing', attempts = attempts + 1, updated_at = ${NOW_SQL}
          WHERE id = ? AND status IN ('pending','retry')`
      )
      .bind(row.id)
      .run();
    if (!claim?.meta?.changes) continue;

    summary.processed++;
    const attempts = (row.attempts || 0) + 1;

    let status;
    let note = null;
    let attemptsSql = "attempts";
    try {
      const outcome = await processEvent(env, row, budget);
      status = outcome.status;
      note = outcome.note || null;
    } catch (e) {
      if (e instanceof BudgetExhausted) {
        // Not a failure: progress so far is kept, the rest resumes next run.
        status = "retry";
        note = "deferred: fetch budget";
        attemptsSql = "attempts - 1";
      } else {
        status = attempts >= MAX_ATTEMPTS ? "failed" : "retry";
        note = redact(e?.message || e, env);
        console.error("[facebook] event processing failed", { id: row.id, attempts, error: note });
      }
    }

    summary[status] = (summary[status] || 0) + 1;
    await db
      .prepare(
        `UPDATE facebook_webhook_events
            SET status = ?, last_error = ?, attempts = ${attemptsSql}, updated_at = ${NOW_SQL}
          WHERE id = ?`
      )
      .bind(status, note, row.id)
      .run();
    if (status === "done") await setState(db, "last_success_at", new Date().toISOString());
  }

  return summary;
}

async function processEvent(env, row, budget) {
  const pageId = configuredPageId(env);
  if (!pageId) throw new Error("FB_PAGE_ID is not configured");
  if (row.page_id !== pageId) return { status: "ignored", note: "other page" };

  let value;
  try {
    value = JSON.parse(row.payload);
  } catch {
    return { status: "ignored", note: "unparseable payload" };
  }

  // Visitor posts on the Page arrive on the same feed; only import the Page's own.
  const fromId = cleanId(value?.from?.id);
  if (fromId && fromId !== pageId) return { status: "ignored", note: "not posted by page" };

  if (row.verb === "remove" || row.verb === "hide") return await handleRemoval(env, row, budget);

  if (row.verb !== "add" && row.verb !== "edited") {
    return { status: "ignored", note: `verb ${row.verb || "none"}` };
  }
  if (!["photo", "status", "post", "album", "photo-album"].includes(row.item)) {
    return { status: "ignored", note: `item ${row.item || "none"}` };
  }
  if (value.published === 0 || value.published === false) {
    return { status: "ignored", note: "unpublished" };
  }

  // Single photo → photo_id; album additions → photo_ids; multi-photo posts
  // are resolved from the post's attachments.
  // New content ("add") imports automatically; an edit of a post the site has
  // never seen is historical and needs an Import decision (facebook-review.js).
  const reviewMode = await webhookReviewMode(env.DB, row);

  const hintPhotoIds = [];
  if (row.photo_id) hintPhotoIds.push(row.photo_id);
  if (Array.isArray(value.photo_ids)) {
    hintPhotoIds.push(...value.photo_ids.map(cleanId).filter(Boolean).slice(0, 100));
  }

  if (env.FB_DISCOVERY_ENABLED === 'true') {
    let state;
    if (row.discovery_state) state = validateDiscovery(JSON.parse(row.discovery_state), pageId);
    else {
      state = initialDiscovery(pageId);
      state.tasks = hintPhotoIds.map(id => ({ edge: 'photo', id, origin: 'post' }));
      if (row.post_id) {
        const post = await graphGet(env, row.post_id, { fields: `${DISCOVERY_POST_FIELDS},is_published,is_hidden` }, budget).catch(e => {
          if (e instanceof BudgetExhausted || !hintPhotoIds.length) throw e;
          return null;
        });
        if (post?.is_published === false || post?.is_hidden === true) return { status: 'ignored', note: 'unpublished or hidden post' };
        if (post?.from?.id === pageId) {
          state.tasks.push({ edge: 'attachments', id: row.post_id, post: { id: post.id, message: post.message || '', created_time: post.created_time || null, permalink_url: post.permalink_url || null, from: post.from, is_published: post.is_published ?? null, is_hidden: post.is_hidden ?? null } });
          // Give the hints the same post context; photo-only events still work.
          for (const task of state.tasks) if (task.edge === 'photo') task.post = state.tasks.at(-1).post;
        } else if (post) return { status: 'ignored', note: 'not posted by page' };
      }
    }
    const report = await runDiscoveryBatch(env, state, { dryRun: false, source: 'webhook', budget, reviewMode });
    await env.DB.prepare(`UPDATE facebook_webhook_events SET discovery_state = ? WHERE id = ?`).bind(JSON.stringify(state), row.id).run();
    if (report.errors.length) throw new Error(report.errors[0].error);
    if (!report.complete) throw new BudgetExhausted();
    return { status: 'done', note: `complete discovery: ${report.photos.length} photos processed` };
  }

  const r = await ingestPost(env, {
    postId: row.post_id,
    hintPhotoIds,
    source: "webhook",
    budget,
    reviewMode,
    // Edits must re-read the post so caption changes are picked up.
    photoEvent: row.item === "photo" && row.verb === "add",
  });
  if (r.ignored) return { status: "ignored", note: r.ignored };
  return {
    status: "done",
    note: `imported ${r.imported}, skipped ${r.skipped}${r.held ? `, held for review ${r.held}` : ""}; project ${r.project?.slug || "-"} (${r.project?.reason || "-"})`,
  };
}

// --- removals on Facebook ----------------------------------------------
//
// A Page-authored remove/hide of a post or photo is acted on only once Graph
// confirms the content is gone (code 100 / subcode 33) or unpublished/hidden.
// Any other error throws, so the event retries (up to MAX_ATTEMPTS) and a
// transient failure never hides anything. Comments, reactions and visitor
// content never count. Confirmed removals hide the photos (public copy
// deleted, master kept) and schedule permanent deletion.

async function handleRemoval(env, row, budget) {
  if (!REMOVABLE_ITEMS.includes(row.item)) {
    return { status: "ignored", note: `${row.item || "none"} ${row.verb}` };
  }
  const db = env.DB;
  const byPhoto = row.item === "photo" && !!row.photo_id;
  const { results = [] } = await (byPhoto
    ? db.prepare(`SELECT fb_photo_id FROM facebook_photos WHERE fb_photo_id = ? AND master_key IS NOT NULL`).bind(row.photo_id)
    : db.prepare(`SELECT fb_photo_id FROM facebook_photos WHERE fb_post_id = ? AND master_key IS NOT NULL`).bind(row.post_id || "")
  ).all();
  if (!results.length) return { status: "ignored", note: `${row.verb}: nothing imported` };

  const gone = await confirmUnavailable(env, byPhoto ? row.photo_id : row.post_id, byPhoto ? "photo" : "post", budget, row.source !== 'reconcile');
  if (!gone) return { status: "ignored", note: `${row.verb} not confirmed; still on Facebook` };

  const days = removedRetentionDays(env);
  for (const r of results) {
    await db
      .prepare(
        `UPDATE facebook_photos
            SET hidden_reason = CASE WHEN hidden = 1 THEN COALESCE(hidden_reason, 'admin') ELSE 'removed_on_facebook' END,
                hidden = 1,
                removed_on_facebook_at = COALESCE(removed_on_facebook_at, ${NOW_SQL}),
                purge_after = COALESCE(purge_after, strftime('%Y-%m-%dT%H:%M:%fZ','now','+${days} days')),
                updated_at = ${NOW_SQL}
          WHERE fb_photo_id = ?`
      )
      .bind(r.fb_photo_id)
      .run();
    await reconcilePhoto(env, r.fb_photo_id);
  }
  if (row.post_id && !byPhoto) {
    await db
      .prepare(`UPDATE facebook_posts SET removed_on_facebook_at = ${NOW_SQL}, updated_at = ${NOW_SQL} WHERE fb_post_id = ?`)
      .bind(row.post_id)
      .run();
  }
  return { status: "done", note: `hid ${results.length} photo(s) removed on Facebook; deleting in ${days} days` };
}

async function confirmUnavailable(env, id, kind, budget, hasRemovalEvent) {
  if (!cleanId(id)) return false;
  try {
    const obj = await graphGet(env, id, { fields: kind === "post" ? "id,is_published,is_hidden" : "id" }, budget);
    return kind === "post" && (obj?.is_published === false || obj?.is_hidden === true);
  } catch (e) {
    // 100/33 also means permissions changed. A periodic scan alone may
    // not use it to hide photos or start the permanent-deletion timer.
    if (e?.graphCode === 100 && e?.graphSubcode === 33) return hasRemovalEvent;
    throw e;
  }
}

// Content that comes back on Facebook (republished, or still attached to a
// post we can read) is shown again if only the removal hid it.
async function restoreReturned(env, photoIds) {
  for (const id of photoIds) {
    const r = await env.DB
      .prepare(
        `UPDATE facebook_photos
            SET hidden = CASE WHEN hidden_reason = 'removed_on_facebook' THEN 0 ELSE hidden END,
                hidden_reason = CASE WHEN hidden_reason = 'removed_on_facebook' THEN NULL ELSE hidden_reason END,
                removed_on_facebook_at = NULL, purge_after = NULL, updated_at = ${NOW_SQL}
          WHERE fb_photo_id = ? AND removed_on_facebook_at IS NOT NULL AND master_key IS NOT NULL`
      )
      .bind(id)
      .run();
    if (r?.meta?.changes) await reconcilePhoto(env, id);
  }
}

// Permanent deletion once the retention period has passed (hourly cron).
// Idempotent: overlapping runs select the same rows and deletes are no-ops.
// `now` is injectable so tests can run the 30-day clock.
export async function purgeExpiredRemovals(env, { now = new Date() } = {}) {
  const { results = [] } = await env.DB
    .prepare(
      `SELECT fb_photo_id, fb_post_id FROM facebook_photos
        WHERE purge_after IS NOT NULL AND purge_after <= ? AND master_key IS NOT NULL
        ORDER BY purge_after
        LIMIT ?`
    )
    .bind(now.toISOString(), PURGE_BATCH)
    .all();
  if (!results.length) return 0;
  const { purged, failed } = await purgePhotos(env, results, [], "deleted after removal on Facebook");
  console.log("[facebook] retention purge", { purged, failed });
  return purged;
}

// Data minimisation for the inbox: processed rows are not needed once Meta's
// retry window has passed.
async function pruneProcessedEvents(env, { now = new Date() } = {}) {
  const cutoff = new Date(now.getTime() - EVENT_RETENTION_DAYS * 86400000).toISOString();
  await env.DB
    .prepare(`DELETE FROM facebook_webhook_events WHERE status IN ('done','ignored') AND updated_at < ?`)
    .bind(cutoff)
    .run();
}

// Retention work only: D1 + R2, never Facebook. Runs on every cron tick,
// including while the integration or imports are switched off, so the
// privacy policy's deletion promises keep holding.
export async function runRetention(env, { now = new Date() } = {}) {
  if (!env.DB || !env.PRIVATE_BUCKET || !env.GALLERY_BUCKET) return 0;
  try {
    const purged = await purgeExpiredRemovals(env, { now });
    await pruneProcessedEvents(env, { now });
    return purged;
  } catch (e) {
    // Tables missing (migration not applied) or a transient error: next hour.
    console.error("[facebook] retention run failed; will retry", redact(e?.message || e, env));
    return 0;
  }
}

// --- ingest one Facebook post (webhook + backfill share this) -----------

function attachmentPhotoIds(post) {
  const ids = [];
  for (const att of post?.attachments?.data || []) {
    if (att?.type === "photo" && cleanId(att?.target?.id)) ids.push(att.target.id);
    for (const sub of att?.subattachments?.data || []) {
      if (sub?.type === "photo" && cleanId(sub?.target?.id)) ids.push(sub.target.id);
    }
  }
  return ids;
}

async function ingestPost(env, { postId, hintPhotoIds = [], source, post = null, budget, dryRun = false, photoEvent = false, reviewMode = "historical" }) {
  const db = env.DB;
  const pageId = configuredPageId(env);
  if (!pageId) throw new Error("FB_PAGE_ID is not configured");

  // A per-photo event for photos we already have needs no Graph calls at all.
  if (photoEvent && hintPhotoIds.length) {
    let known = 0;
    for (const id of hintPhotoIds) {
      const row = await getPhotoRow(db, id);
      if (row && row.status !== "failed") known++;
    }
    if (known === hintPhotoIds.length) return { imported: 0, skipped: known, project: null, photos: known };
  }

  postId = cleanId(postId);
  if (!post && postId) {
    try {
      post = await graphGet(env, postId, { fields: POST_FIELDS }, budget);
    } catch (e) {
      // Photo-only events can still be imported from their photo ids.
      if (e instanceof BudgetExhausted || !hintPhotoIds.length) throw e;
      console.warn("[facebook] post lookup failed; using photo ids only:", redact(e?.message || e, env));
    }
  }
  if (post && cleanId(post?.from?.id) && post.from.id !== pageId) {
    return { ignored: "not posted by page" };
  }

  const photoIds = [...new Set([...hintPhotoIds, ...attachmentPhotoIds(post)])];
  if (!photoIds.length) return { ignored: "no photos" };

  if (!dryRun && post) {
    await refreshPostText(db, post);
    await restoreReturned(env, photoIds);
  }

  // Skip photos we already have (any status but failed); admin decisions on
  // them are never revisited by sync.
  let pending = [];
  let skipped = 0;
  for (const id of photoIds) {
    const row = await getPhotoRow(db, id);
    if (row && row.status !== "failed") skipped++;
    else pending.push({ id, row });
  }
  // Review gate before grouping, so a post whose photos all need review never
  // creates or links a project. importPhoto checks again before each claim.
  const allowed = [];
  for (const p of pending) {
    if (await reviewGate(env, p.id, { mode: reviewMode })) skipped++;
    else allowed.push(p);
  }
  pending = allowed;
  if (!pending.length) return { imported: 0, skipped, project: null, photos: photoIds.length };

  // Grouping needs one photo's details (album); the rest are fetched one at a
  // time while importing, so a large album makes steady progress per run.
  const isForeign = (photo) => cleanId(photo?.from?.id) && photo.from.id !== pageId;
  // Profile pictures and cover photos are branding, never portfolio content.
  const isExcluded = (photo) => isForeign(photo) || isBrandingPhoto(photo);
  let first = null;
  while (pending.length && !first) {
    const photo = await graphGet(env, pending[0].id, { fields: PHOTO_FIELDS }, budget);
    if (isExcluded(photo)) {
      pending.shift();
      skipped++;
    } else {
      first = photo;
    }
  }
  if (!first) return { imported: 0, skipped, project: null, photos: photoIds.length };

  const context = {
    postId: postId || cleanId(post?.id),
    message: typeof post?.message === "string" ? post.message : first.name || "",
    createdTime: toIso(post?.created_time) || toIso(first.created_time),
    permalink: typeof post?.permalink_url === "string" ? post.permalink_url : null,
  };
  // Caption control tags (docs/facebook-hashtags.md): live content only.
  const tags = liveTags(context.message, reviewMode);
  context.category = tags.category;
  context.highlight = tags.highlight;
  context.live = reviewMode === "live";

  const project = await assignProject(env, {
    context,
    photos: [first],
    photoCount: pending.length,
    dryRun,
    source,
  });
  if (dryRun) {
    return { imported: 0, skipped, project, newPhotos: pending.length, photos: photoIds.length, context };
  }
  // Ambiguous project: nothing is imported. Live photos are held as "Review
  // later" with the reason, so they appear on /admin/facebook-review.
  if (project.action === "hold") {
    if (reviewMode !== "live") return { imported: 0, skipped: skipped + pending.length, project, photos: photoIds.length };
    let held = 0;
    for (const { id } of pending) {
      const photo = id === first.id ? first : await graphGet(env, id, { fields: PHOTO_FIELDS }, budget);
      if (isExcluded(photo)) { skipped++; continue; }
      if (await holdForReview(db, photo, project, context)) held++;
      else skipped++;
    }
    return { imported: 0, skipped, held, project, photos: photoIds.length };
  }

  if (context.postId) {
    await db
      .prepare(
        `INSERT INTO facebook_posts (fb_post_id, page_id, message, created_time, permalink, project_id, grouping_reason, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(fb_post_id) DO UPDATE SET
           message = excluded.message, permalink = COALESCE(excluded.permalink, permalink),
           updated_at = ${NOW_SQL}`
      )
      .bind(
        context.postId,
        pageId,
        context.message.slice(0, 5000),
        context.createdTime,
        context.permalink,
        project.id,
        project.reason,
        source
      )
      .run();
  }

  let imported = 0;
  for (const { id } of pending) {
    const photo = id === first.id ? first : await graphGet(env, id, { fields: PHOTO_FIELDS }, budget);
    if (isExcluded(photo)) {
      skipped++;
      continue;
    }
    const r = await importPhoto(env, photo, { context, projectId: project.id, source, budget, reviewMode });
    if (r.imported) imported++;
    else skipped++;
  }
  return { imported, skipped, project, photos: photoIds.length };
}

// An edited caption replaces the stored post text, and the caption of every
// photo that was showing the old post text. Photos with their own Facebook
// caption keep it. Grouping and admin decisions are not revisited.
async function refreshPostText(db, post) {
  const postId = cleanId(post?.id);
  if (!postId || typeof post.message !== "string") return false;
  const old = await db.prepare(`SELECT message FROM facebook_posts WHERE fb_post_id = ?`).bind(postId).first();
  if (!old) return false;

  const message = post.message.slice(0, 5000);
  if ((old.message || "") === message) return false;
  // Text deleted on request stays deleted, even if the post is edited later.
  const live = await db
    .prepare(`SELECT COUNT(*) AS n FROM facebook_photos WHERE fb_post_id = ? AND master_key IS NOT NULL`)
    .bind(postId)
    .first();
  if (!live?.n) return false;
  await db.batch([
    db
      .prepare(
        `UPDATE facebook_photos SET caption = ?, caption_from_post = 1, updated_at = ${NOW_SQL}
          WHERE fb_post_id = ? AND master_key IS NOT NULL
            AND (caption_from_post = 1 OR (caption_from_post IS NULL AND caption IS ?))`
      )
      .bind(message || null, postId, old.message || null),
    db
      .prepare(
        `UPDATE facebook_posts SET message = ?, permalink = COALESCE(?, permalink), updated_at = ${NOW_SQL}
          WHERE fb_post_id = ?`
      )
      .bind(message, typeof post.permalink_url === "string" ? post.permalink_url : null, postId),
  ]);
  // An edited caption can add or remove #highlight. Category tags are not
  // re-applied: they only name the category of a new gallery.
  await setTagHighlight(db, "fb_post_id = ? AND master_key IS NOT NULL", [postId], parseControlTags(message).highlight);
  return true;
}

// --- project grouping ---------------------------------------------------
//
// In order:
//   1. post already grouped (re-delivery, edit, or added photos) → same project
//   2. photos in one named Facebook album → that album's project (create once)
//   3. caption names exactly one existing project (multi-word, non-generic
//      name; manual galleries included) → that project
//   4. "completed build" evidence: ≥3 photos and completion wording → new
//      project named from the caption
//   5. otherwise → Recent Project Updates

async function assignProject(env, { context, photos, photoCount = photos.length, dryRun }) {
  const db = env.DB;

  if (context.postId) {
    const post = await db
      .prepare(
        `SELECT p.id, p.slug, p.name FROM facebook_posts fp JOIN facebook_projects p ON p.id = fp.project_id
          WHERE fp.fb_post_id = ?`
      )
      .bind(context.postId)
      .first();
    if (post) return { ...post, reason: "post", action: "reuse" };
  }

  const albums = new Map();
  for (const p of photos) {
    const id = cleanId(p?.album?.id);
    const name = typeof p?.album?.name === "string" ? p.album.name.trim() : "";
    if (id && name && !GENERIC_ALBUM_RE.test(name)) albums.set(id, name);
  }
  if (albums.size === 1) {
    const [[albumId, albumName]] = [...albums];
    const existing = await db
      .prepare(`SELECT id, slug, name FROM facebook_projects WHERE fb_album_id = ?
                 UNION ALL SELECT p.id, p.slug, p.name FROM facebook_album_mappings m JOIN facebook_projects p ON p.id = m.project_id WHERE m.album_id = ?
                 LIMIT 1`)
      .bind(albumId, albumId)
      .first();
    if (existing) return { ...existing, reason: "album", action: "reuse" };
    const decision = albumDestination(albumName, await readAlbumTargets(env));
    if (decision.kind === "reuse") {
      // The album's name is exactly an existing gallery: use it, never a second gallery.
      const t = decision.target;
      if (dryRun) return { id: t.id ?? null, slug: t.slug ?? null, name: t.name, reason: "album-match", action: t.id ? "reuse" : "link" };
      const p = t.id ? { id: t.id, slug: t.slug, name: t.name } : await getOrCreateLinkedProject(env, t.prefix, t.name, "auto");
      await db.prepare("INSERT OR IGNORE INTO facebook_album_mappings (album_id, project_id) VALUES (?, ?)").bind(albumId, p.id).run();
      return { ...p, reason: "album-match", action: t.id ? "reuse" : "link" };
    }
    if (decision.kind === "hold") return { id: null, slug: null, name: albumName, reason: decision.reason, action: "hold", candidates: decision.candidates };
    if (dryRun) return { id: null, slug: null, name: albumName, reason: "album", action: "create" };
    return {
      ...(await createProject(env, { name: albumName, albumId, reason: "album", category: context.category || "projects" })),
      reason: "album",
      action: "create",
    };
  }

  const matches = await matchExistingProjects(env, context.message);
  if (matches.length > 1) {
    return { id: null, slug: null, name: null, reason: "several-galleries", action: "hold", candidates: matches.map((m) => m.name).slice(0, 5) };
  }
  if (matches.length === 1) {
    const m = matches[0];
    if (m.id) return { id: m.id, slug: m.slug, name: m.name, reason: "caption", action: "reuse" };
    // Manual R2 gallery: reuse (or create once) a link row pointing at it.
    if (dryRun) return { id: null, slug: null, name: m.name, reason: "caption", action: "link", destination: `manual:${m.prefix}` };
    const linked = await getOrCreateLinkedProject(env, m.prefix, m.name, "auto");
    return { ...linked, reason: "caption", action: "link" };
  }

  if (photoCount >= 3 && COMPLETION_RE.test(context.message || "")) {
    // A finished job with no album: the caption doesn't reliably name the
    // project, so the admin names it (the caption's first sentence is offered).
    const suggested = projectNameFromCaption(context.message, context.createdTime);
    return { id: null, slug: null, name: null, reason: "needs-name", action: "hold", suggested: /^Project – /.test(suggested) ? null : suggested };
  }

  if (dryRun) return { id: null, slug: RECENT_SLUG, name: RECENT_NAME, reason: "ambiguous", action: "recent" };
  return { ...(await getRecentProject(env)), reason: "ambiguous", action: "recent" };
}

function significantName(name) {
  const words = normalizeWords(name).split(" ").filter(Boolean);
  if (words.length < 2) return null;
  if (!words.some((w) => w.length >= 3 && !GENERIC_WORDS.has(w))) return null;
  return words.join(" ");
}

async function matchExistingProjects(env, message) {
  const caption = ` ${normalizeWords(message)} `;
  if (caption.trim().length < 3) return [];

  const candidates = [];
  const { results = [] } = await env.DB
    .prepare(
      `SELECT id, slug, name, linked_prefix FROM facebook_projects WHERE kind = 'project'`
    )
    .all();
  const linkedPrefixes = new Set();
  for (const r of results) {
    candidates.push({ id: r.id, slug: r.slug, name: r.name });
    if (r.linked_prefix) linkedPrefixes.add(r.linked_prefix);
  }
  for (const m of await listManualProjects(env)) {
    if (!linkedPrefixes.has(m.prefix)) candidates.push({ id: null, prefix: m.prefix, name: m.name });
  }

  const seen = new Set();
  const out = [];
  for (const c of candidates) {
    const n = significantName(c.name);
    if (!n || !caption.includes(` ${n} `)) continue;
    const key = c.id ? `id:${c.id}` : `prefix:${c.prefix}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(c);
    }
  }
  return out;
}

function projectNameFromCaption(message, createdIso) {
  let line = firstLine(message, 400)
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[#@]\w+/g, "")
    .replace(/[^\p{L}\p{N}\s'&,.\-]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  line = line.split(/(?<=[.!?])\s/)[0].replace(/[.,!?\s]+$/, "");
  if (line.length > 60) line = line.slice(0, 60).replace(/\s+\S*$/, "");
  if (line.split(" ").length >= 2 && line.length >= 8) return line;

  const d = createdIso ? new Date(createdIso) : new Date();
  const month = d.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
  return `Project – ${month}`;
}

async function r2ProjectSlugs(env) {
  const slugs = new Set();
  for (const m of await listManualProjects(env)) slugs.add(slugify(m.name));
  return slugs;
}

async function createProject(env, { name, albumId = null, reason, category = "projects", createdBy = "auto", linkedPrefix = null }) {
  const db = env.DB;
  const cleanName = String(name).trim().slice(0, 80) || "Project";
  const taken = await r2ProjectSlugs(env);
  const base = slugify(cleanName);

  for (let i = 1; i <= 50; i++) {
    const slug = i === 1 ? base : `${base}-${i}`;
    if (slug === RECENT_SLUG || taken.has(slug)) continue;
    const ins = await db
      .prepare(
        `INSERT OR IGNORE INTO facebook_projects
           (slug, name, kind, category, fb_album_id, linked_prefix, created_by, grouping_reason, name_locked)
         VALUES (?, ?, 'project', ?, ?, ?, ?, ?, ?)`
      )
      .bind(slug, cleanName, category, albumId, linkedPrefix, createdBy, reason, createdBy === "admin" ? 1 : 0)
      .run();
    if (ins?.meta?.changes) {
      return await db.prepare(`SELECT id, slug, name FROM facebook_projects WHERE slug = ?`).bind(slug).first();
    }
    // Lost a race on the unique album / linked prefix: use the winner.
    if (albumId) {
      const row = await db
        .prepare(`SELECT id, slug, name FROM facebook_projects WHERE fb_album_id = ?`)
        .bind(albumId)
        .first();
      if (row) return row;
    }
    if (linkedPrefix) {
      const row = await db
        .prepare(`SELECT id, slug, name FROM facebook_projects WHERE linked_prefix = ?`)
        .bind(linkedPrefix)
        .first();
      if (row) return row;
    }
  }
  throw new Error("Could not allocate a project slug");
}

async function getOrCreateLinkedProject(env, prefix, name, createdBy) {
  const row = await env.DB
    .prepare(`SELECT id, slug, name FROM facebook_projects WHERE linked_prefix = ?`)
    .bind(prefix)
    .first();
  if (row) return row;
  return await createProject(env, { name, reason: "linked", createdBy, linkedPrefix: prefix, category: categoryForPrefix(prefix) });
}

async function getRecentProject(env) {
  await env.DB
    .prepare(
      `INSERT OR IGNORE INTO facebook_projects (slug, name, kind, category, created_by, grouping_reason)
       VALUES (?, ?, 'recent', 'projects', 'auto', 'ambiguous')`
    )
    .bind(RECENT_SLUG, RECENT_NAME)
    .run();
  return await env.DB
    .prepare(`SELECT id, slug, name FROM facebook_projects WHERE slug = ?`)
    .bind(RECENT_SLUG)
    .first();
}

// Existing manually uploaded galleries (R2 folders) that count as projects.
async function listManualProjects(env) {
  const out = [];
  for (const root of MANUAL_PROJECT_ROOTS) {
    const res = await env.GALLERY_BUCKET.list({ prefix: root, delimiter: "/" });
    for (const prefix of res.delimitedPrefixes || []) {
      const name = prefix.replace(/\/$/, "").split("/").pop().replace(/[_]+/g, " ");
      out.push({ prefix, name });
    }
  }
  return out;
}

// --- photo import + publication ------------------------------------------

async function getPhotoRow(db, photoId) {
  return await db
    .prepare(`SELECT fb_photo_id, status, hidden, project_id, project_locked, master_key, fb_post_id, removed_on_facebook_at FROM facebook_photos WHERE fb_photo_id = ?`)
    .bind(photoId)
    .first();
}

// Caption control tags apply to live content only; historical imports ignore them.
function liveTags(message, reviewMode) {
  return reviewMode === "live" ? parseControlTags(message) : { category: null, highlight: false, conflict: false, tags: [] };
}

// Sets highlight from a caption tag on rows the admin hasn't locked. Fails
// soft (returns false) when migration 018 isn't applied.
async function setTagHighlight(db, where, binds, on) {
  try {
    await db.prepare(`UPDATE facebook_photos SET highlight = ? WHERE ${where} AND highlight_locked = 0`).bind(on ? 1 : 0, ...binds).run();
    return true;
  } catch (e) {
    if (/no such column/i.test(String(e?.message || e))) return false;
    throw e;
  }
}

// Where a new album's photos go (live content):
//   reuse  its name is exactly one existing gallery (Facebook or website)
//   hold   it resembles existing galleries, or has no distinctive word
//   create a new gallery named after the album
function albumDestination(name, targets) {
  const c = classifyAlbum(name, targets, GENERIC_WORDS);
  if (c.kind === "exact") return { kind: "reuse", target: c.candidates[0] };
  if (c.kind === "review") return { kind: "hold", reason: "similar-gallery", candidates: c.candidates.map((t) => t.name).slice(0, 5) };
  if (c.kind !== "unmatched") return { kind: "hold", reason: "ambiguous-name", candidates: [] };
  const distinctive = normalizeWords(name).split(" ").filter((w) => w.length >= 3 && !GENERIC_WORDS.has(w));
  return distinctive.length ? { kind: "create" } : { kind: "hold", reason: "ambiguous-name", candidates: [] };
}

const HOLD_TEXT = {
  "similar-gallery": "the album name resembles an existing gallery",
  "ambiguous-name": "the album name doesn't identify a project",
  "several-galleries": "the caption names several galleries",
  "needs-name": "a finished job with no album needs a gallery name",
};

// Holds a live photo for the admin: a "Review later" decision (never over an
// existing decision) explaining why, so it appears on /admin/facebook-review.
// Returns true when held. Nothing is imported or published.
async function holdForReview(db, photo, project, context = {}) {
  const id = cleanId(photo?.id);
  if (!id) return false;
  const parts = [`Held automatically ${new Date().toISOString().slice(0, 10)}: ${HOLD_TEXT[project.reason] || "needs a gallery"}`];
  if (project.candidates?.length) parts.push(`similar: ${project.candidates.join(", ")}`);
  if (project.suggested) parts.push(`suggested name: ${project.suggested}`);
  if (context.category) parts.push(`#${context.category.replace("-", "")} tag`);
  try {
    const r = await db
      .prepare(`INSERT INTO facebook_photo_reviews (fb_photo_id, album_id, decision, note) VALUES (?, ?, 'later', ?) ON CONFLICT(fb_photo_id) DO NOTHING`)
      .bind(id, cleanId(photo?.album?.id), parts.join("; ").slice(0, 500))
      .run();
    return !!r?.meta?.changes || !!(await db.prepare(`SELECT 1 FROM facebook_photo_reviews WHERE fb_photo_id = ?`).bind(id).first());
  } catch (e) {
    if (/no such table/i.test(String(e?.message || e))) { console.warn("[facebook] can't hold for review without migration 017; photo left unimported", id); return false; }
    throw e;
  }
}

function isBrandingPhoto(photo) {
  return albumCollectionKind(photo?.album?.name) === "branding";
}

function pickLargestImage(images) {
  if (!Array.isArray(images)) return null;
  let best = null;
  for (const img of images) {
    if (!img || typeof img.source !== "string") continue;
    const w = Number(img.width) || 0;
    if (!best || w > (Number(best.width) || 0)) best = img;
  }
  return best;
}

function assertFacebookCdnUrl(raw) {
  const u = new URL(raw);
  if (u.protocol !== "https:" || !ALLOWED_IMAGE_HOST.test(u.hostname)) {
    throw new Error("Image URL is not a Facebook CDN URL");
  }
  return u.toString();
}

async function importPhoto(env, photo, { context = {}, projectId, source, budget, reviewMode }) {
  const db = env.DB;
  if (!db || !env.GALLERY_BUCKET || !env.PRIVATE_BUCKET) {
    throw new Error("Missing DB, GALLERY_BUCKET or PRIVATE_BUCKET binding");
  }

  const photoId = cleanId(photo?.id);
  if (!photoId) throw new Error("Photo has no valid id");
  const pageId = configuredPageId(env);

  // Per-photo review gate, before any claim: an excluded photo leaves no row,
  // so a later "import" decision can still import it (idempotent re-runs).
  // Callers must say "live" explicitly; anything else counts as historical.
  const excluded = await reviewGate(env, photoId, { mode: reviewMode });
  if (excluded) return { imported: false, reason: excluded };
  if (isBrandingPhoto(photo)) return { imported: false, reason: "branding-album" };

  // Claim: a new row, or a previously failed one. A failed row keeps any
  // admin-chosen project and hidden flag.
  const ins = await db
    .prepare(
      `INSERT OR IGNORE INTO facebook_photos (fb_photo_id, fb_post_id, page_id, source, status, project_id)
       VALUES (?, ?, ?, ?, 'importing', ?)`
    )
    .bind(photoId, cleanId(context.postId), pageId || "", source, projectId)
    .run();
  if (!ins?.meta?.changes) {
    const retry = await db
      .prepare(
        `UPDATE facebook_photos
            SET status = 'importing',
                project_id = CASE WHEN project_locked = 1 OR project_id IS NOT NULL THEN project_id ELSE ? END,
                updated_at = ${NOW_SQL}
          WHERE fb_photo_id = ? AND status = 'failed'`
      )
      .bind(projectId, photoId)
      .run();
    if (!retry?.meta?.changes) return { imported: false, reason: "duplicate" };
  }

  try {
    const best = pickLargestImage(photo.images);
    if (!best) throw new Error("Photo has no downloadable image");
    const src = assertFacebookCdnUrl(best.source);

    // The extension isn't known until download, so look for any existing master.
    let masterKey = null;
    let contentType = null;
    let size = null;
    for (const [type, ext] of Object.entries(EXT_BY_TYPE)) {
      const head = await env.PRIVATE_BUCKET.head(`${FACEBOOK_PREFIX}${photoId}.${ext}`);
      if (head) {
        masterKey = `${FACEBOOK_PREFIX}${photoId}.${ext}`;
        contentType = type;
        size = head.size;
        break;
      }
    }

    if (!masterKey) {
      budget?.take();
      const resp = await fetch(src, { redirect: "manual", signal: AbortSignal.timeout(30000) });
      if (!resp.ok) throw new Error(`Image download failed (${resp.status})`);

      contentType = (resp.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
      const ext = EXT_BY_TYPE[contentType];
      if (!ext) throw new Error(`Unsupported image type ${contentType || "unknown"}`);
      if (Number(resp.headers.get("Content-Length") || "0") > MAX_IMAGE_BYTES) {
        throw new Error("Image too large");
      }
      const bytes = await resp.arrayBuffer();
      if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error("Image too large");

      masterKey = `${FACEBOOK_PREFIX}${photoId}.${ext}`;
      size = bytes.byteLength;
      await env.PRIVATE_BUCKET.put(masterKey, bytes, {
        httpMetadata: { contentType },
        customMetadata: { source: "facebook", fbPhotoId: photoId },
      });
    }

    const photoCaption = typeof photo.name === "string" && photo.name.trim() ? photo.name : null;
    const caption = photoCaption ?? (context.postId ? context.message || null : null);

    const committed = await db
      .prepare(
        `UPDATE facebook_photos
            SET status = 'imported', master_key = ?, content_type = ?, bytes = ?, width = ?, height = ?,
                caption = ?, caption_from_post = ?, fb_created_time = ?, permalink = ?, album_id = ?, album_name = ?,
                fb_post_id = COALESCE(fb_post_id, ?), last_error = NULL, updated_at = ${NOW_SQL}
          WHERE fb_photo_id = ? AND status = 'importing'`
      )
      .bind(
        masterKey,
        contentType,
        size,
        Number(best.width) || null,
        Number(best.height) || null,
        caption ? caption.slice(0, 5000) : null,
        photoCaption && (!context.postId || comparableCaption(photoCaption) !== comparableCaption(context.message)) ? 0 : 1,
        toIso(photo.created_time) || context.createdTime || null,
        typeof photo.link === "string" ? photo.link.slice(0, 500) : context.permalink,
        cleanId(photo?.album?.id),
        typeof photo?.album?.name === "string" ? photo.album.name.slice(0, 200) : null,
        cleanId(context.postId),
        photoId
      )
      .run();

    if (!committed.meta.changes) {
      const current = await getPhotoRow(db, photoId);
      if (isPurged(current)) await env.PRIVATE_BUCKET.delete(masterKey);
      return { imported: false, reason: 'suppressed-during-import' };
    }

    if (context.highlight === true) await setTagHighlight(db, "fb_photo_id = ?", [photoId], true);
    await reconcilePhoto(env, photoId);
    return { imported: true, key: masterKey };
  } catch (e) {
    const msg = e instanceof BudgetExhausted ? e.message : redact(e?.message || e, env);
    await db
      .prepare(
        `UPDATE facebook_photos SET status = 'failed', last_error = ?, updated_at = ${NOW_SQL}
          WHERE fb_photo_id = ? AND NOT (status = 'imported' AND master_key IS NULL)`
      )
      .bind(msg, photoId)
      .run();
    if (e instanceof BudgetExhausted) throw e;
    throw new Error(msg);
  }
}

// Make the public copy match the visibility rule. Idempotent; safe to run
// concurrently. Only touches GALLERY_BUCKET keys under Facebook/ that this
// module wrote (customMetadata.source === "facebook").
export async function reconcilePhoto(env, photoId) {
  const db = env.DB;
  const row = await db
    .prepare(
      `SELECT ph.fb_photo_id, ph.status, ph.hidden, ph.master_key, ph.content_type,
              ph.public_key, p.hidden AS project_hidden
         FROM facebook_photos ph LEFT JOIN facebook_projects p ON p.id = ph.project_id
        WHERE ph.fb_photo_id = ?`
    )
    .bind(photoId)
    .first();
  if (!row || !row.master_key) return { visible: false };

  const publicKey = row.master_key; // same key, different (public) bucket
  if (!publicKey.startsWith(FACEBOOK_PREFIX)) throw new Error("Unexpected master key");

  const visible =
    row.status === "imported" && !row.hidden && row.project_hidden !== null && !row.project_hidden;

  const existing = await env.GALLERY_BUCKET.head(publicKey);
  if (visible) {
    if (!existing) {
      const master = await env.PRIVATE_BUCKET.get(row.master_key);
      if (!master) throw new Error("Master copy missing");
      await env.GALLERY_BUCKET.put(publicKey, await master.arrayBuffer(), {
        httpMetadata: { contentType: row.content_type || "image/jpeg", cacheControl: PUBLIC_CACHE_CONTROL },
        customMetadata: { source: "facebook", fbPhotoId: row.fb_photo_id },
      });
    }
    const fresh = await db.prepare(`SELECT ph.status,ph.hidden,ph.master_key,p.hidden AS project_hidden FROM facebook_photos ph LEFT JOIN facebook_projects p ON p.id=ph.project_id WHERE ph.fb_photo_id=?`).bind(photoId).first();
    if (!fresh?.master_key || fresh.status !== 'imported' || fresh.hidden || fresh.project_hidden === null || fresh.project_hidden) {
      const stray = await env.GALLERY_BUCKET.head(publicKey);
      if (stray?.customMetadata?.source === 'facebook') await env.GALLERY_BUCKET.delete(publicKey);
      return { visible: false };
    }
    if (row.public_key !== publicKey) {
      await db
        .prepare(`UPDATE facebook_photos SET public_key = ?, updated_at = ${NOW_SQL} WHERE fb_photo_id = ?`)
        .bind(publicKey, photoId)
        .run();
    }
    return { visible: true };
  }

  if (existing && existing.customMetadata?.source === "facebook") {
    await env.GALLERY_BUCKET.delete(publicKey);
  }
  if (row.public_key !== null) {
    await db
      .prepare(`UPDATE facebook_photos SET public_key = NULL, updated_at = ${NOW_SQL} WHERE fb_photo_id = ?`)
      .bind(photoId)
      .run();
  }
  return { visible: false };
}

async function reconcileProject(env, projectId) {
  const { results = [] } = await env.DB
    .prepare(`SELECT fb_photo_id FROM facebook_photos WHERE project_id = ?`)
    .bind(projectId)
    .all();
  for (const r of results) await reconcilePhoto(env, r.fb_photo_id);
  return results.length;
}

// --- public gallery integration (called from index.js) ------------------
//
// These fail soft: if D1 is unbound or the migration hasn't been applied, the
// existing R2 gallery keeps working with no Facebook content.

function comparableCaption(text) {
  return typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
}

function uniquePhotoCaption(row) {
  const caption = comparableCaption(row.caption);
  return caption && row.caption_from_post !== 1 && caption !== comparableCaption(row.post_message)
    ? row.caption.trim()
    : null;
}

function toItem(row, urls) {
  const full = urls.publicUrl(row.public_key);
  const ext = row.public_key.split(".").pop();
  const date = (row.fb_created_time || "").slice(0, 10) || "0000-00-00";
  return {
    // Name sorts chronologically on the project page (it sorts by name).
    name: `${date}_${row.fb_photo_id}.${ext}`,
    full,
    thumb: urls.thumbUrl(full),
    description: stripControlTags(uniquePhotoCaption(row)) || null,
    createdTime: row.fb_created_time || null,
    id: row.fb_photo_id,
    source: "facebook",
  };
}

// Shared with facebook-image.js: the image gate must agree with the listings.
export const VISIBLE_PHOTO_SQL = `ph.status = 'imported' AND ph.hidden = 0 AND ph.public_key IS NOT NULL
  AND p.hidden = 0`;

// Homepage Highlights from Facebook: visible photos with highlight = 1.
// Fails soft (no Facebook highlights) when migration 018 isn't applied.
const MAX_FACEBOOK_HIGHLIGHTS = 60;
export async function listFacebookHighlights(env, urls) {
  if (!env.DB) return [];
  try {
    const { results = [] } = await env.DB
      .prepare(
        `SELECT ph.fb_photo_id, ph.public_key, ph.fb_created_time
           FROM facebook_photos ph JOIN facebook_projects p ON p.id = ph.project_id
          WHERE ph.highlight = 1 AND ${VISIBLE_PHOTO_SQL}
          ORDER BY ph.fb_created_time DESC LIMIT ?`
      )
      .bind(MAX_FACEBOOK_HIGHLIGHTS)
      .all();
    return results.map((r) => {
      const full = urls.publicUrl(r.public_key);
      const date = (r.fb_created_time || "").slice(0, 10) || "0000-00-00";
      return { name: `facebook_${date}_${r.fb_photo_id}.${r.public_key.split(".").pop()}`, full, thumb: urls.thumbUrl(full), source: "facebook" };
    });
  } catch (e) {
    console.error("[facebook] listFacebookHighlights error:", e?.message || e);
    return [];
  }
}

export async function listFacebookProjects(env, category, urls) {
  if (!env.DB || !FB_CATEGORIES.includes(category)) return [];
  try {
    const { results = [] } = await env.DB
      .prepare(
        `SELECT p.id, p.slug, p.name, p.kind, ph.fb_photo_id, ph.public_key, ph.fb_created_time, ph.caption
           FROM facebook_projects p JOIN facebook_photos ph ON ph.project_id = p.id
          WHERE p.category = ? AND p.linked_prefix IS NULL AND ${VISIBLE_PHOTO_SQL}
          ORDER BY ph.fb_created_time DESC
          LIMIT 5000`
      )
      .bind(category)
      .all();

    const byProject = new Map();
    for (const r of results) {
      if (!byProject.has(r.id)) byProject.set(r.id, { meta: r, rows: [] });
      byProject.get(r.id).rows.push(r);
    }

    const out = [];
    for (const { meta, rows } of byProject.values()) {
      const previews = rows.slice(0, 3).map((r) => {
        const full = urls.publicUrl(r.public_key);
        return { full, thumb: urls.thumbUrl(full) };
      });
      const latest = rows[0].fb_created_time || "";
      out.push({
        slug: meta.slug,
        prefix: null,
        name: meta.name,
        year: latest.slice(0, 4),
        location: "",
        summary: "",
        previews,
        images: { thumb: previews[0].thumb, full: previews[0].full },
        source: "facebook",
      });
    }
    return out;
  } catch (e) {
    console.error("[facebook] listFacebookProjects error:", e?.message || e);
    return [];
  }
}

// Choose the first eligible post recorded for this gallery, not the newest
// upload or the oldest Facebook date. A later historical backfill cannot
// replace it simply by discovering older posts. Only visible photo sources
// contribute text; never republish a removed or hidden source's description.
async function publicProjectDescription(db, project) {
  if (project.description_override !== null) return project.description_override ?? "";
  if (project.kind === "recent") return "";
  const post = await db.prepare(
    `SELECT fp.message FROM facebook_posts fp
      WHERE fp.removed_on_facebook_at IS NULL AND NULLIF(TRIM(fp.message), '') IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM facebook_photos ph WHERE ph.project_id = ? AND ph.fb_post_id = fp.fb_post_id
            AND ph.status = 'imported' AND ph.hidden = 0 AND ph.public_key IS NOT NULL
        )
      ORDER BY fp.rowid LIMIT 1`
  ).bind(project.id).first();
  return stripControlTags(post?.message?.trim() || "") || "";
}

// Public gallery page ceiling (matches the R2 gallery list page).
const MAX_PUBLIC_PROJECT_PHOTOS = 1000;

async function publicProjectPhotos(db, projectId, urls) {
  const { results = [] } = await db.prepare(
    `SELECT ph.fb_photo_id, ph.public_key, ph.fb_created_time, ph.caption,
            ph.caption_from_post, fp.message AS post_message
       FROM facebook_photos ph JOIN facebook_projects p ON p.id = ph.project_id
       LEFT JOIN facebook_posts fp ON fp.fb_post_id = ph.fb_post_id
      WHERE p.id = ? AND ${VISIBLE_PHOTO_SQL}
      ORDER BY ph.fb_created_time, ph.fb_photo_id
      LIMIT ?`
  ).bind(projectId, MAX_PUBLIC_PROJECT_PHOTOS).all();
  return results.map(row => toItem(row, urls));
}

// key: "slug" or "category/slug" (as accepted by ?project=)
export async function getFacebookProject(env, key, urls) {
  if (!env.DB) return null;
  let category = null;
  let slug = key;
  if (key.includes("/")) [category, slug] = key.split("/", 2);
  if (category && !FB_CATEGORIES.includes(category)) return null;

  try {
    const project = await env.DB
      .prepare(
        `SELECT id, slug, name, category, kind, description_override FROM facebook_projects
          WHERE slug = ? AND hidden = 0 AND linked_prefix IS NULL`
      )
      .bind(slug)
      .first();
    if (!project || (category && project.category !== category)) return null;

    const items = await publicProjectPhotos(env.DB, project.id, urls);
    if (!items.length) return null;
    return { project: { name: project.name, description: await publicProjectDescription(env.DB, project) }, items };
  } catch (e) {
    console.error("[facebook] getFacebookProject error:", e?.message || e);
    return null;
  }
}

// Facebook photos merged into an existing manual gallery (R2 prefix).
export async function getLinkedFacebookGallery(env, prefix, urls) {
  if (!env.DB || !prefix) return { items: [], description: "" };
  try {
    const project = await env.DB.prepare(
      "SELECT id, kind, description_override FROM facebook_projects WHERE linked_prefix = ? AND hidden = 0"
    ).bind(prefix).first();
    if (!project) return { items: [], description: "" };
    return {
      items: await publicProjectPhotos(env.DB, project.id, urls),
      description: await publicProjectDescription(env.DB, project),
    };
  } catch (e) {
    console.error("[facebook] getLinkedFacebookGallery error:", e?.message || e);
    return { items: [], description: "" };
  }
}

// --- Graph API ----------------------------------------------------------

function graphGet(env, path, params = {}, budget = null) {
  return graphRequest(env, "GET", path, params, budget);
}

async function graphRequest(env, method, path, params = {}, budget = null, signal = null) {
  const token = env.FB_PAGE_ACCESS_TOKEN;
  if (!token) throw new Error("FB_PAGE_ACCESS_TOKEN is not configured");

  const version = env.FB_GRAPH_VERSION;
  if (!GRAPH_VERSION_RE.test(version || "")) throw new Error("FB_GRAPH_VERSION is invalid");
  if (!/^(me|[0-9_]{1,64}(\/(albums|photos|posts|attachments|subattachments|subscribed_apps))?)$/.test(path)) throw new Error("Invalid Graph path");

  budget?.take();

  const url = new URL(`https://graph.facebook.com/${version}/${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  // appsecret_proof ties the token to this app, limiting damage if it ever leaks.
  if (env.FB_APP_SECRET) {
    url.searchParams.set("appsecret_proof", bytesToHex(await hmacSha256(env.FB_APP_SECRET, token)));
  }

  // Token goes in a header so it never appears in URLs or logs.
  const resp = await fetch(url.toString(), { method, headers: { Authorization: `Bearer ${token}` }, signal: signal || AbortSignal.timeout(20000) });
  const data = await resp.json().catch(() => {
    signal?.throwIfAborted();
    return null;
  });
  if (!resp.ok || data?.error) {
    const code = data?.error?.code ?? "?";
    const err = new Error(`Graph API error ${resp.status}/${code}: ${redact(data?.error?.message || "", env)}`);
    err.graphStatus = resp.status;
    err.graphCode = data?.error?.code ?? null;
    err.graphSubcode = data?.error?.error_subcode ?? null;
    throw err;
  }
  return data;
}

// --- targeted historical import (admin only; caller enforces requireAdmin) ---
//
// Imports an explicit list of reviewed photo IDs from ONE album into ONE
// existing project, without scanning the Page. Every photo is checked before
// anything is written; a real run refuses the whole batch unless every photo
// passes and the number of new photos equals `expectedCount`.
// Writes only facebook_photos rows, R2 objects for the new photos, and the
// usual sync timestamps. Never touches album mappings, projects, posts,
// review decisions, discovery jobs or the backfill cursor.
//
// POST /api/gallery-api/facebook/backfill
//   { targeted: true, dryRun: true|false, albumId, projectId, photoIds: [...], expectedCount, mixedAlbum? }

const MAX_TARGETED_PHOTOS = 10;

async function runTargetedImport(env, input, { previewProject = null } = {}) {
  const dryRun = input.dryRun !== false;
  const pageId = configuredPageId(env);
  if (!pageId || !env.DB) return jsonResult({ error: "Missing Facebook configuration" }, 500);

  const albumId = cleanId(input.albumId);
  const projectId = Number.isSafeInteger(input.projectId) && input.projectId > 0 ? input.projectId : null;
  const raw = Array.isArray(input.photoIds) ? input.photoIds : null;
  if (previewProject && input.dryRun === false) return jsonResult({ error: "A gallery that isn't linked yet can only be checked" }, 400);
  if (!albumId || (!projectId && !previewProject) || !raw) return jsonResult({ error: "albumId, projectId and photoIds are required" }, 400);
  if (!raw.length || raw.length > MAX_TARGETED_PHOTOS) return jsonResult({ error: `photoIds must list 1-${MAX_TARGETED_PHOTOS} photos` }, 400);
  const photoIds = raw.map(cleanId);
  if (photoIds.some((id) => !id) || new Set(photoIds).size !== photoIds.length) {
    return jsonResult({ error: "photoIds must be unique Facebook photo IDs" }, 400);
  }
  if (!dryRun && !(Number.isSafeInteger(input.expectedCount) && input.expectedCount > 0)) {
    return jsonResult({ error: "expectedCount is required for a real run" }, 400);
  }

  // Destination: an existing, visible project. Normally the album must be
  // linked to it. A mixed album (several projects, e.g. Mobile uploads) is
  // never linked: with mixedAlbum: true each batch names its own project, and
  // no mapping is written, so later photos in that album are not affected.
  const mixed = input.mixedAlbum === true;
  // previewProject: a manual gallery with no linked record yet (dry run only).
  const project = previewProject || await env.DB
    .prepare(`SELECT id, slug, name, kind, hidden, fb_album_id FROM facebook_projects WHERE id = ?`)
    .bind(projectId)
    .first();
  if (!project) return jsonResult({ error: "Project not found" }, 404);
  if (project.kind !== "project" || project.hidden) return jsonResult({ error: "Project must be a visible portfolio project" }, 409);
  const [mappedTo, ownedBy] = await Promise.all([
    env.DB.prepare(`SELECT project_id FROM facebook_album_mappings WHERE album_id = ?`).bind(albumId).first(),
    env.DB.prepare(`SELECT id FROM facebook_projects WHERE fb_album_id = ?`).bind(albumId).first(),
  ]);
  if (mixed || previewProject) {
    if (mappedTo || ownedBy) return jsonResult({ error: "This album is linked to a gallery; import it without mixedAlbum" }, 409);
  } else if (project.fb_album_id !== albumId && mappedTo?.project_id !== projectId) {
    return jsonResult({ error: "This album is not linked to that project" }, 409);
  }

  const budget = newBudget(FETCH_BUDGET);
  const photos = [];
  try {
    for (const id of photoIds) {
      const entry = { id, outcome: "new", reason: null };
      photos.push(entry);
      const review = await env.DB
        .prepare(`SELECT decision, album_id FROM facebook_photo_reviews WHERE fb_photo_id = ?`)
        .bind(id)
        .first();
      if (review?.decision !== "import") { entry.outcome = "refused"; entry.reason = review ? `review-${review.decision}` : "review-unreviewed"; continue; }
      if (review.album_id !== albumId) { entry.outcome = "refused"; entry.reason = "review-album-mismatch"; continue; }
      const existing = await getPhotoRow(env.DB, id);
      if (existing && existing.status !== "failed") {
        entry.outcome = "existing";
        entry.reason = existing.hidden || existing.removed_on_facebook_at ? "suppressed" : "already-imported";
        continue;
      }
      const photo = await graphGet(env, id, { fields: PHOTO_FIELDS }, budget);
      if (cleanId(photo?.id) !== id) { entry.outcome = "refused"; entry.reason = "graph-id-mismatch"; continue; }
      if (cleanId(photo?.from?.id) && photo.from.id !== pageId) { entry.outcome = "refused"; entry.reason = "not-page-photo"; continue; }
      if (cleanId(photo?.album?.id) !== albumId) { entry.outcome = "refused"; entry.reason = "album-mismatch"; continue; }
      if (isBrandingPhoto(photo)) { entry.outcome = "refused"; entry.reason = "branding-album"; continue; }
      const best = pickLargestImage(photo.images);
      try { if (!best) throw new Error(); assertFacebookCdnUrl(best.source); }
      catch { entry.outcome = "refused"; entry.reason = "no-facebook-image"; continue; }
      entry.createdTime = toIso(photo.created_time);
      entry.width = Number(best.width) || null;
      entry.height = Number(best.height) || null;
      entry.photo = photo;
    }
  } catch (e) {
    return jsonResult({ error: redact(e?.message || e, env) }, 502);
  }

  const count = (o) => photos.filter((p) => p.outcome === o).length;
  const report = {
    targeted: true,
    dryRun,
    mixedAlbum: mixed,
    album: albumId,
    destination: { id: project.id ?? null, slug: project.slug ?? null, name: project.name, ...(project.linked_prefix ? { linkedPrefix: project.linked_prefix } : {}) },
    requested: photoIds.length,
    new: count("new"),
    existing: count("existing"),
    refused: count("refused"),
    imported: 0,
    failed: [],
  };
  const out = () => ({ ...report, photos: photos.map(({ photo, ...p }) => p) });

  if (dryRun) return jsonResult(out());
  if (report.refused) return jsonResult({ ...out(), error: "Some photos failed the checks; nothing was imported" }, 409);
  if (report.new !== input.expectedCount) {
    return jsonResult({ ...out(), error: `Expected ${input.expectedCount} new photos but found ${report.new}; nothing was imported` }, 409);
  }

  for (const entry of photos) {
    if (entry.outcome !== "new") continue;
    try {
      const r = await importPhoto(env, entry.photo, {
        context: { postId: null, message: "", createdTime: entry.createdTime, permalink: null },
        projectId: project.id,
        source: "backfill",
        budget,
        reviewMode: "historical",
      });
      if (r.imported) {
        entry.outcome = "imported";
        report.imported++;
        // From a mixed album the gallery was chosen per photo: sync must never move it.
        if (mixed) await env.DB.prepare(`UPDATE facebook_photos SET project_locked = 1 WHERE fb_photo_id = ?`).bind(entry.id).run();
      }
      else { entry.outcome = "existing"; entry.reason = r.reason; }
    } catch (e) {
      entry.outcome = "failed";
      entry.reason = redact(e?.message || e, env);
      report.failed.push({ id: entry.id, error: entry.reason });
      if (e instanceof BudgetExhausted) break;
    }
  }
  const stamp = new Date().toISOString();
  await setState(env.DB, "last_backfill_at", stamp);
  if (report.imported) await setState(env.DB, "last_success_at", stamp);
  console.log("[facebook] targeted import", { album: albumId, project: project.id, imported: report.imported, failed: report.failed.length });
  return jsonResult(out(), report.failed.length ? 207 : 200);
}

// --- reviewed import from /admin/facebook-review (admin only) -----------
//
// The owner approves photos one by one, then clicks Import Approved Photos.
// This is narrower than the historical import and has its own switch
// (FB_REVIEWED_IMPORT_ENABLED), so the global FB_HISTORICAL_IMPORT_ENABLED
// stays off:
// - import-plan (GET, D1 only): the album's Import-approved photo IDs, split
//   into not-yet-imported and already imported, plus its linked gallery.
// - import-run (POST): one bounded batch (<= MAX_TARGETED_PHOTOS explicit IDs)
//   through runTargetedImport, so every check there applies: Import decision
//   for this album, Graph confirms album and Page, no branding, not already
//   imported, destination rules, expectedCount. It never lists albums or
//   posts, so it can't start a historical scan. A real run also needs the
//   confirmation phrase and a JSON body (no form posts), and is rate limited.

export const IMPORT_CONFIRMATION = "IMPORT APPROVED";
const IMPORT_PLAN_LIMIT = 1000;

async function adminImportPlan(env, request) {
  const albumId = cleanId(new URL(request.url).searchParams.get("albumId"));
  if (!albumId) return jsonResult({ error: "albumId required" }, 400);
  let rows = [];
  try {
    rows = (await env.DB
      .prepare(`SELECT r.fb_photo_id AS id, p.status, p.hidden, p.removed_on_facebook_at, p.master_key
                  FROM facebook_photo_reviews r LEFT JOIN facebook_photos p ON p.fb_photo_id = r.fb_photo_id
                 WHERE r.album_id = ? AND r.decision = 'import' ORDER BY r.fb_photo_id LIMIT ?`)
      .bind(albumId, IMPORT_PLAN_LIMIT)
      .all()).results || [];
  } catch (e) {
    if (!/no such table/i.test(String(e?.message || e))) throw e;
  }
  const pending = rows.filter((r) => !r.status || r.status === "failed").map((r) => r.id);
  const imported = rows.filter((r) => r.status && r.status !== "failed").map((r) => r.id);
  const [mapped, owner, projects] = await Promise.all([
    env.DB.prepare(`SELECT p.id, p.name, p.slug, p.kind, p.hidden FROM facebook_album_mappings m JOIN facebook_projects p ON p.id = m.project_id WHERE m.album_id = ?`).bind(albumId).first(),
    env.DB.prepare(`SELECT id, name, slug, kind, hidden FROM facebook_projects WHERE fb_album_id = ?`).bind(albumId).first(),
    env.DB.prepare(`SELECT id, name, slug, category, linked_prefix, hidden FROM facebook_projects WHERE kind = 'project'`).all(),
  ]);
  const linked = mapped || owner;
  return jsonResult({
    albumId,
    enabled: env.FB_REVIEWED_IMPORT_ENABLED === "true",
    batchSize: MAX_TARGETED_PHOTOS,
    pending,
    imported,
    linked: linked ? { id: linked.id, name: linked.name, slug: linked.slug, usable: linked.kind === "project" && !linked.hidden } : null,
    galleries: importDestinations(projects.results || [], await listManualProjects(env)),
    confirmation: IMPORT_CONFIRMATION,
  });
}

async function adminImportRun(env, request, body) {
  const type = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return jsonResult({ error: "JSON body required" }, 415);
  const dryRun = body?.dryRun !== false;
  if (!dryRun) {
    if (env.FB_REVIEWED_IMPORT_ENABLED !== "true") return jsonResult({ error: "Reviewed importing is switched off" }, 403);
    if (body?.confirm !== IMPORT_CONFIRMATION) return jsonResult({ error: `Confirmation required: {"confirm":"${IMPORT_CONFIRMATION}"}` }, 400);
  }
  if (env.REVIEW_LIMITER) {
    const { success } = await env.REVIEW_LIMITER.limit({ key: dryRun ? "import-dry" : "import-run" });
    if (!success) return jsonResult({ error: "Too many import requests; try again shortly" }, 429);
  } else if (!dryRun) {
    return jsonResult({ error: "Import rate limiter is not configured" }, 503);
  }
  // A manual website gallery chosen by its folder. If it is already linked,
  // that record is used. If not, only a check is possible here; the page
  // first creates the link with project-create { linkedPrefix } (which reuses
  // an existing link), then imports by projectId.
  let projectId = body?.projectId;
  let previewProject = null;
  if (body?.linkedPrefix !== undefined) {
    const prefix = typeof body.linkedPrefix === "string" ? body.linkedPrefix : "";
    const manual = (await listManualProjects(env)).find((m) => m.prefix === prefix);
    if (!manual) return jsonResult({ error: "Unknown website gallery" }, 400);
    const linked = await env.DB.prepare(`SELECT id FROM facebook_projects WHERE linked_prefix = ?`).bind(prefix).first();
    if (linked) projectId = linked.id;
    else if (!dryRun) return jsonResult({ error: "Link this website gallery first (project-create with linkedPrefix)" }, 409);
    else previewProject = { id: null, slug: null, name: manual.name, kind: "project", hidden: 0, fb_album_id: null, linked_prefix: prefix };
  }
  return await runTargetedImport(env, {
    dryRun,
    albumId: body?.albumId,
    projectId,
    photoIds: body?.photoIds,
    expectedCount: body?.expectedCount,
    mixedAlbum: body?.mixedAlbum === true,
  }, { previewProject });
}

const ROOT_CATEGORY = { "Projects/": "projects", "New Construction/": "new-construction", "Remodels/": "remodels", "Furniture/": "furniture" };
const CATEGORY_ORDER = ["projects", "new-construction", "remodels", "furniture"];

function categoryForPrefix(prefix) {
  const root = Object.keys(ROOT_CATEGORY).find((r) => String(prefix || "").startsWith(r));
  return root ? ROOT_CATEGORY[root] : "projects";
}

// Destinations for Import Approved Photos: visible Facebook galleries plus
// every manual website gallery (Projects, New Construction, Remodels,
// Furniture; never Highlights or Apparel). A manual gallery already linked
// appears once, with its record id; an unlinked one has id null and is
// linked on confirmation. Hidden galleries are left out.
export function importDestinations(projects, manual) {
  const linkedByPrefix = new Map(projects.filter((p) => p.linked_prefix).map((p) => [p.linked_prefix, p]));
  const out = [];
  for (const m of manual) {
    const p = linkedByPrefix.get(m.prefix);
    if (p?.hidden) continue;
    out.push({ value: p ? `project:${p.id}` : `manual:${m.prefix}`, id: p ? p.id : null, name: m.name, slug: p?.slug ?? null,
      category: categoryForPrefix(m.prefix), linkedPrefix: m.prefix, source: "website" });
  }
  for (const p of projects) {
    if (p.linked_prefix || p.hidden) continue;
    out.push({ value: `project:${p.id}`, id: p.id, name: p.name, slug: p.slug, category: CATEGORY_ORDER.includes(p.category) ? p.category : "projects", linkedPrefix: null, source: "facebook" });
  }
  return out.sort((a, b) => CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) || a.name.localeCompare(b.name));
}

// --- historical backfill (admin only; caller enforces requireAdmin) ----
//
// Walks the Page's own posts newest → oldest, using the same ingestPost +
// grouping as the webhook. Resumable: the cursor is returned and stored in D1
// (pass {resume:true} to continue from it). A batch that runs out of fetch
// budget returns the same cursor so the remainder is picked up next call;
// finished photos are skipped cheaply via D1.

export async function runFacebookBackfill(request, env) {
  const input = (await request.json().catch(() => ({}))) ?? {};
  if (input.dryRun === false && env.FB_HISTORICAL_IMPORT_ENABLED !== "true") {
    return jsonResult({ error: "Historical importing is disabled. Preview is available." }, 403);
  }
  if (input.discovery === true) return await runFacebookDiscovery(env, input);
  if (input.targeted === true) return await runTargetedImport(env, input);
  const pageId = configuredPageId(env);
  if (!pageId) return { status: 500, body: { error: "FB_PAGE_ID is not configured" } };
  if (!env.DB) return { status: 500, body: { error: "Missing DB binding" } };

  const dryRun = input?.dryRun !== false;
  let limit = Math.floor(Number(input?.limit) || 5);
  limit = Math.min(Math.max(limit, 1), MAX_BACKFILL_POSTS);

  let after = typeof input?.after === "string" ? input.after : null;
  if (!after && input?.resume === true) after = await getState(env.DB, "backfill_cursor");
  if (after && !/^[A-Za-z0-9_=-]{1,512}$/.test(after)) {
    return { status: 400, body: { error: "Invalid cursor" } };
  }

  const budget = newBudget();
  try {
    const page = await graphGet(
      env,
      `${pageId}/posts`,
      { fields: POST_FIELDS, limit, after },
      budget
    );
    const posts = (page?.data || []).filter((p) => cleanId(p?.id));
    const next = page?.paging?.next ? page?.paging?.cursors?.after || null : null;

    const result = {
      dryRun, scanned: posts.length, withoutPhotos: 0, oldestCreatedTime: null,
      posts: [], imported: 0, skipped: 0, failed: [], next, complete: true,
    };
    for (const post of posts) {
      const t = toIso(post.created_time);
      if (t && (!result.oldestCreatedTime || t < result.oldestCreatedTime)) result.oldestCreatedTime = t;
    }

    for (const post of posts) {
      if (!attachmentPhotoIds(post).length) {
        result.withoutPhotos++;
        continue;
      }
      try {
        const r = await ingestPost(env, { postId: post.id, post, source: "backfill", budget, dryRun, reviewMode: "historical" });
        result.imported += r.imported || 0;
        result.skipped += r.skipped || 0;
        result.posts.push({
          postId: post.id,
          createdTime: toIso(post.created_time),
          caption: firstLine(post.message, 120) || null,
          photos: r.photos || 0,
          newPhotos: dryRun ? r.newPhotos || 0 : r.imported || 0,
          project: r.project ? { name: r.project.name, action: r.project.action, reason: r.project.reason } : null,
          ignored: r.ignored || null,
        });
      } catch (e) {
        if (e instanceof BudgetExhausted) {
          // Re-run this same page next time; completed photos are skipped.
          result.complete = false;
          result.next = after;
          break;
        }
        result.failed.push({ postId: post.id, error: redact(e?.message || e, env) });
      }
    }

    if (!dryRun) {
      if (result.complete) await setState(env.DB, "backfill_cursor", result.next || "");
      await setState(env.DB, "last_backfill_at", new Date().toISOString());
      if (result.imported) await setState(env.DB, "last_success_at", new Date().toISOString());
      console.log("[facebook] backfill batch", {
        imported: result.imported,
        skipped: result.skipped,
        failed: result.failed.length,
        complete: result.complete,
      });
    }
    return { status: 200, body: result };
  } catch (e) {
    const msg = e instanceof BudgetExhausted ? e.message : redact(e?.message || e, env);
    console.error("[facebook] backfill error:", msg);
    return { status: 502, body: { error: msg } };
  }
}

// --- admin controls (caller enforces requireAdmin) -----------------------

function jsonResult(body, status = 200) {
  return { status, body };
}

function projectOut(r) {
  const visible = !r.hidden && (r.visible_count || 0) > 0;
  let publicPath = null;
  if (visible && !r.linked_prefix) {
    publicPath = r.category === "projects" ? `/projects/${r.slug}` : `/services/${r.category}/${r.slug}`;
  }
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    kind: r.kind,
    category: r.category,
    hidden: !!r.hidden,
    linkedPrefix: r.linked_prefix || null,
    nameLocked: !!r.name_locked,
    descriptionOverride: r.description_override ?? null,
    photoCount: r.photo_count || 0,
    visibleCount: r.visible_count || 0,
    publicPath,
  };
}

// Explicit projection for admin project reads (no SELECT p.*).
const PROJECT_COLUMNS =
  "p.id, p.slug, p.name, p.kind, p.category, p.fb_album_id, p.linked_prefix, p.hidden, p.name_locked, p.description_override, p.updated_at";

async function loadProject(db, id) {
  return await db
    .prepare(
      `SELECT ${PROJECT_COLUMNS},
              (SELECT COUNT(*) FROM facebook_photos ph WHERE ph.project_id = p.id) AS photo_count,
              (SELECT COUNT(*) FROM facebook_photos ph WHERE ph.project_id = p.id
                 AND ph.status = 'imported' AND ph.hidden = 0 AND ph.public_key IS NOT NULL) AS visible_count
         FROM facebook_projects p WHERE p.id = ?`
    )
    .bind(id)
    .first();
}

// Helpers the review module needs, injected to avoid a circular import.
const REVIEW_HELPERS = {
  graphGet: (...a) => graphGet(...a),
  jsonResult: (...a) => jsonResult(...a),
  configuredPageId: (env) => configuredPageId(env),
  newBudget: (n) => newBudget(n),
  readAlbumTargets: (env) => readAlbumTargets(env),
  listManualProjects: (env) => listManualProjects(env),
  classifyAlbum: (...a) => classifyAlbum(...a),
  albumCollectionKind: (name) => albumCollectionKind(name),
  assertFacebookCdnUrl: (url) => assertFacebookCdnUrl(url),
  redact: (m, env) => redact(m, env),
  get GENERIC_WORDS() { return GENERIC_WORDS; },
  get MANUAL_PROJECT_ROOTS() { return MANUAL_PROJECT_ROOTS; },
};

export async function handleFacebookAdmin(request, env, sub, urls) {
  const db = env.DB;
  if (!db) return jsonResult({ error: "Missing DB binding" }, 500);

  try {
    // Historical photo review (facebook-review.js): read-only Graph/R2 access
    // plus decision labels. Handled before the generic JSON body parse.
    if (sub.startsWith("review-")) {
      return (await handleReviewAdmin(request, env, sub, REVIEW_HELPERS)) || jsonResult({ error: "Not found" }, 404);
    }
    if (sub === "overview" && request.method === "GET") return await adminOverview(env);
    if (sub === "photos" && request.method === "GET") return await adminPhotos(env, request, urls);
    if (sub === "import-plan" && request.method === "GET") return await adminImportPlan(env, request);
    if (sub === "photo-file" && request.method === "GET") return await adminPhotoFile(env, request);
    if (sub === "health" && request.method === "GET") return await adminHealth(env);
    if (request.method !== "POST") return jsonResult({ error: "Not found" }, 404);

    const body = await request.json().catch(() => ({}));
    if (sub === "subscribe") return await adminSubscribe(env, body);
    if (sub === "purge") return await adminPurge(env, body);
    if (sub === "project-update") return await adminProjectUpdate(env, body);
    if (sub === "project-create") return await adminProjectCreate(env, body);
    if (sub === "album-link") return await adminAlbumLink(env, body);
    if (sub === "gallery-create") return await adminGalleryCreate(env, request, body);
    if (sub === "discovery-start") return await adminDiscoveryStart(env, request, body);
    if (sub === "import-run") return await adminImportRun(env, request, body);
    if (sub === "photo-update") return await adminPhotoUpdate(env, body);
    if (sub === "retry") return await adminRetry(env);
    return jsonResult({ error: "Not found" }, 404);
  } catch (e) {
    const msg = redact(e?.message || e, env);
    console.error("[facebook] admin error:", msg);
    return jsonResult({ error: "Admin action failed" }, 500);
  }
}

async function adminOverview(env) {
  const db = env.DB;
  const [events, photos, failures, projects, state] = await Promise.all([
    db.prepare(`SELECT status, COUNT(*) AS n FROM facebook_webhook_events GROUP BY status`).all(),
    db
      .prepare(
        `SELECT SUM(status = 'imported' AND master_key IS NOT NULL) AS imported, SUM(status = 'failed') AS failed,
                SUM(hidden = 1 AND master_key IS NOT NULL) AS hidden,
                SUM(status = 'imported' AND master_key IS NULL) AS deleted,
                SUM(purge_after IS NOT NULL AND master_key IS NOT NULL) AS scheduled FROM facebook_photos`
      )
      .first(),
    db
      .prepare(
        `SELECT 'event' AS kind, CAST(id AS TEXT) AS ref, attempts, last_error AS error, updated_at
           FROM facebook_webhook_events WHERE status IN ('retry','failed')
         UNION ALL
         SELECT 'photo', fb_photo_id, NULL, last_error, updated_at
           FROM facebook_photos WHERE status = 'failed'
         ORDER BY updated_at DESC LIMIT 20`
      )
      .all(),
    db
      .prepare(
        `SELECT ${PROJECT_COLUMNS},
                (SELECT COUNT(*) FROM facebook_photos ph WHERE ph.project_id = p.id) AS photo_count,
                (SELECT COUNT(*) FROM facebook_photos ph WHERE ph.project_id = p.id
                   AND ph.status = 'imported' AND ph.hidden = 0 AND ph.public_key IS NOT NULL) AS visible_count
           FROM facebook_projects p ORDER BY p.kind = 'recent' DESC, p.updated_at DESC, p.id LIMIT 1000`
      )
      .all(),
    db.prepare(`SELECT key, value FROM facebook_sync_state`).all(),
  ]);

  const st = Object.fromEntries((state.results || []).map((r) => [r.key, r.value]));
  let discovery = [];
  if (env.FB_DISCOVERY_ENABLED === 'true') {
    discovery = (await db.prepare('SELECT mode,status,attempts,next_attempt_at,last_error,updated_at FROM facebook_discovery_jobs').all()).results || [];
    for (const job of discovery) if (job.last_error) failures.results.push({ kind: 'discovery', ref: job.mode, attempts: job.attempts, error: job.last_error, updated_at: job.updated_at });
  }
  const counts = { pending: 0, processing: 0, retry: 0, done: 0, ignored: 0, failed: 0 };
  for (const r of events.results || []) counts[r.status] = r.n;

  const manualProjects = await listManualProjects(env);
  return jsonResult({
    autoImport: autoImportEnabled(env),
    historicalImportEnabled: env.FB_HISTORICAL_IMPORT_ENABLED === "true",
    discovery,
    albumTargets: albumTargets(projects.results || [], manualProjects),
    sync: {
      lastEventReceivedAt: st.last_event_received_at || null,
      lastSuccessAt: st.last_success_at || null,
      lastBackfillAt: st.last_backfill_at || null,
      backfillCursor: st.backfill_cursor || null,
      events: counts,
      photos: {
        imported: photos?.imported || 0,
        failed: photos?.failed || 0,
        hidden: photos?.hidden || 0,
        deleted: photos?.deleted || 0,
        scheduledForDeletion: photos?.scheduled || 0,
      },
      removedRetentionDays: removedRetentionDays(env),
      recentFailures: (failures.results || []).map((r) => ({
        kind: r.kind,
        ref: r.ref,
        attempts: r.attempts,
        error: r.error,
        updatedAt: r.updated_at,
      })),
    },
    projects: (projects.results || []).map(projectOut),
    manualProjects,
  });
}

// Explicit projection for the admin photo lists (no SELECT *). The highlight
// columns come from migration 018; without it the list falls back to the
// older columns (highlight flags read as false), like the other 018 paths.
const ADMIN_PHOTO_BASE_COLUMNS =
  "fb_photo_id, fb_post_id, project_id, hidden, project_locked, status, caption, fb_created_time, permalink, removed_on_facebook_at, master_key, hidden_reason, purge_after, last_error, public_key";
const ADMIN_PHOTO_COLUMNS = `${ADMIN_PHOTO_BASE_COLUMNS}, highlight, highlight_locked`;

async function adminPhotos(env, request, urls) {
  const params = new URL(request.url).searchParams;
  let query;
  if (params.get("hidden") === "1") {
    query = (cols) => env.DB.prepare(
      `SELECT ${cols} FROM facebook_photos WHERE hidden = 1 ORDER BY fb_created_time DESC, fb_photo_id LIMIT 500`
    );
  } else {
    const projectId = Number(params.get("projectId"));
    if (!Number.isInteger(projectId) || projectId < 1) return jsonResult({ error: "projectId required" }, 400);
    query = (cols) => env.DB
      .prepare(`SELECT ${cols} FROM facebook_photos WHERE project_id = ? ORDER BY fb_created_time DESC, fb_photo_id LIMIT 500`)
      .bind(projectId);
  }
  let results;
  try {
    ({ results = [] } = await query(ADMIN_PHOTO_COLUMNS).all());
  } catch (e) {
    if (!/no such column/i.test(String(e?.message || e))) throw e;
    ({ results = [] } = await query(ADMIN_PHOTO_BASE_COLUMNS).all());
  }
  return jsonResult({
    photos: results.map((r) => ({
      photoId: r.fb_photo_id,
      postId: r.fb_post_id,
      projectId: r.project_id,
      hidden: !!r.hidden,
      projectLocked: !!r.project_locked,
      highlight: !!r.highlight,
      highlightLocked: !!r.highlight_locked,
      status: r.status,
      caption: r.caption ? r.caption.slice(0, 500) : null,
      createdTime: r.fb_created_time,
      permalink: r.permalink,
      removedOnFacebook: !!r.removed_on_facebook_at,
      deleted: isPurged(r),
      hiddenReason: isPurged(r) ? null : r.hidden_reason || null,
      deleteAfter: isPurged(r) ? null : r.purge_after || null,
      error: r.last_error,
      previewUrl: isPurged(r) ? null : `/api/gallery-api/facebook/admin/photo-file?id=${encodeURIComponent(r.fb_photo_id)}`,
      publicUrl: r.public_key ? urls.publicUrl(r.public_key) : null,
    })),
  });
}

async function adminPhotoFile(env, request) {
  const id = cleanId(new URL(request.url).searchParams.get("id"));
  if (!id) return jsonResult({ error: "Not found" }, 404);
  const row = await env.DB
    .prepare(`SELECT master_key FROM facebook_photos WHERE fb_photo_id = ?`)
    .bind(id)
    .first();
  if (!row?.master_key || !env.PRIVATE_BUCKET) return jsonResult({ error: "Not found" }, 404);
  const obj = await env.PRIVATE_BUCKET.get(row.master_key);
  if (!obj) return jsonResult({ error: "Not found" }, 404);
  return {
    response: new Response(obj.body, {
      headers: {
        "Content-Type": obj.httpMetadata?.contentType || "image/jpeg",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    }),
  };
}

async function adminProjectUpdate(env, body) {
  const id = Number(body?.projectId);
  if (!Number.isInteger(id)) return jsonResult({ error: "projectId required" }, 400);
  const project = await loadProject(env.DB, id);
  if (!project) return jsonResult({ error: "Not found" }, 404);

  const sets = [];
  const binds = [];
  if (body.name !== undefined) {
    const name = String(body.name).trim().slice(0, 80);
    if (!name) return jsonResult({ error: "Name required" }, 400);
    // Slug stays the same so existing URLs keep working.
    sets.push("name = ?", "name_locked = 1");
    binds.push(name);
  }
  if (body.hidden !== undefined) {
    sets.push("hidden = ?");
    binds.push(body.hidden ? 1 : 0);
  }
  if (body.category !== undefined) {
    if (!FB_CATEGORIES.includes(body.category)) return jsonResult({ error: "Invalid category" }, 400);
    sets.push("category = ?");
    binds.push(body.category);
  }
  if (body.description !== undefined) {
    if (body.description !== null && (typeof body.description !== "string" || body.description.length > 5000)) {
      return jsonResult({ error: "Description must be text of at most 5000 characters or null" }, 400);
    }
    sets.push("description_override = ?");
    binds.push(body.description?.trim() ?? null);
  }
  if (!sets.length) return jsonResult({ error: "Nothing to update" }, 400);

  await env.DB
    .prepare(`UPDATE facebook_projects SET ${sets.join(", ")}, updated_at = ${NOW_SQL} WHERE id = ?`)
    .bind(...binds, id)
    .run();
  if (body.hidden !== undefined) await reconcileProject(env, id);

  return jsonResult({ ok: true, project: projectOut(await loadProject(env.DB, id)) });
}

async function adminProjectCreate(env, body) {
  const name = String(body?.name || "").trim().slice(0, 80);
  if (!name) return jsonResult({ error: "Name required" }, 400);

  if (body.linkedPrefix !== undefined && body.linkedPrefix !== null && body.linkedPrefix !== "") {
    const prefix = String(body.linkedPrefix);
    const manual = await listManualProjects(env);
    if (!manual.some((m) => m.prefix === prefix)) return jsonResult({ error: "Unknown gallery" }, 400);
    const p = await getOrCreateLinkedProject(env, prefix, name, "admin");
    return jsonResult({ ok: true, project: projectOut(await loadProject(env.DB, p.id)) });
  }

  const category = body.category === undefined ? "projects" : body.category;
  if (!FB_CATEGORIES.includes(category)) return jsonResult({ error: "Invalid category" }, 400);
  const p = await createProject(env, { name, reason: "admin", category, createdBy: "admin" });
  return jsonResult({ ok: true, project: projectOut(await loadProject(env.DB, p.id)) });
}

// Link one Page album to one existing portfolio gallery, without importing
// anything. Needed before a targeted import into a gallery that was created
// by hand or linked to a manual folder. Writes one locked album mapping row;
// later photos added to the album on Facebook follow it (normal live rule).
// Refuses branding and generic albums (Mobile uploads stays unmapped), the
// Recent Project Updates gallery, albums the Page doesn't own, and albums
// already linked to a different gallery.
// Create New Gallery from /admin/facebook-review. Checks every existing
// gallery (Facebook and website) first: an exact name match is refused and
// returned, a similar name needs allowSimilar, and a real create needs the
// confirmation phrase. The new gallery is empty and stays off the website
// until photos are imported into it.
export const GALLERY_CONFIRMATION = "CREATE GALLERY";
async function adminGalleryCreate(env, request, body) {
  const type = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return jsonResult({ error: "JSON body required" }, 415);
  const name = typeof body?.name === "string" ? body.name.replace(/\s+/g, " ").trim() : "";
  if (name.length < 2 || name.length > 80 || !/\p{L}/u.test(name)) return jsonResult({ error: "Enter a gallery name of 2-80 characters" }, 400);
  const category = body?.category;
  if (!FB_CATEGORIES.includes(category)) return jsonResult({ error: "Choose Projects, New Construction, Remodels or Furniture" }, 400);
  const dryRun = body?.dryRun !== false;

  const targets = await readAlbumTargets(env);
  const key = normalizeWords(name);
  const out = (t) => ({ value: t.value, id: t.id ?? null, name: t.name, category: t.category, prefix: t.prefix || null });
  const existing = targets.filter((t) => normalizeWords(t.name) === key).map(out);
  const c = classifyAlbum(name, targets, GENERIC_WORDS);
  const similar = (c.kind === "review" ? c.candidates : []).map(out).filter((t) => !existing.some((e) => e.value === t.value)).slice(0, 8);
  if (existing.length) return jsonResult({ error: "A gallery with this name already exists", existing, similar }, 409);
  if (similar.length && body?.allowSimilar !== true) return jsonResult({ error: "Similar galleries exist; confirm it is a different project", existing, similar }, 409);
  if (dryRun) return jsonResult({ ok: true, dryRun: true, wouldCreate: { name, category }, similar });
  if (body?.confirm !== GALLERY_CONFIRMATION) return jsonResult({ error: `Confirmation required: {"confirm":"${GALLERY_CONFIRMATION}"}` }, 400);
  const p = await createProject(env, { name, reason: "admin", category, createdBy: "admin" });
  console.log("[facebook] gallery created from review page", { id: p.id, category });
  return jsonResult({ ok: true, project: projectOut(await loadProject(env.DB, p.id)) });
}

async function adminAlbumLink(env, body) {
  const albumId = cleanId(body?.albumId);
  const projectId = Number.isSafeInteger(body?.projectId) && body.projectId > 0 ? body.projectId : null;
  if (!albumId || !projectId) return jsonResult({ error: "albumId and projectId required" }, 400);
  const pageId = configuredPageId(env);
  if (!pageId) return jsonResult({ error: "FB_PAGE_ID is not configured" }, 500);

  const project = await env.DB.prepare(`SELECT id, slug, name, kind, fb_album_id FROM facebook_projects WHERE id = ?`).bind(projectId).first();
  if (!project) return jsonResult({ error: "Project not found" }, 404);
  if (project.kind !== "project") return jsonResult({ error: "Albums can't be linked to Recent Project Updates" }, 409);

  const [mapped, owner] = await Promise.all([
    env.DB.prepare(`SELECT project_id FROM facebook_album_mappings WHERE album_id = ?`).bind(albumId).first(),
    env.DB.prepare(`SELECT id FROM facebook_projects WHERE fb_album_id = ?`).bind(albumId).first(),
  ]);
  const linkedTo = mapped?.project_id ?? owner?.id ?? null;
  if (linkedTo !== null && linkedTo !== projectId) return jsonResult({ error: "This album is already linked to another gallery", projectId: linkedTo }, 409);

  let album;
  try {
    album = await graphGet(env, albumId, { fields: "id,name,from" }, newBudget(2));
  } catch (e) {
    return jsonResult({ error: redact(e?.message || e, env) }, 502);
  }
  if (cleanId(album?.id) !== albumId || cleanId(album?.from?.id) !== pageId) return jsonResult({ error: "Album not found on this Page" }, 404);
  const kind = albumCollectionKind(album.name);
  if (kind !== "project") return jsonResult({ error: `${kind === "branding" ? "Branding" : "Unsorted"} albums can't be linked to a gallery` }, 409);

  if (mapped?.project_id === projectId || project.fb_album_id === albumId) {
    return jsonResult({ ok: true, changed: false, albumId, project: { id: project.id, slug: project.slug, name: project.name } });
  }
  await env.DB
    .prepare(`INSERT INTO facebook_album_mappings (album_id, project_id, locked) VALUES (?, ?, 1)
              ON CONFLICT(album_id) DO NOTHING`)
    .bind(albumId, projectId)
    .run();
  const now = await env.DB.prepare(`SELECT project_id FROM facebook_album_mappings WHERE album_id = ?`).bind(albumId).first();
  if (now?.project_id !== projectId) return jsonResult({ error: "This album is already linked to another gallery", projectId: now?.project_id ?? null }, 409);
  console.log("[facebook] album linked", { albumId, projectId });
  return jsonResult({ ok: true, changed: true, albumId, album: String(album.name || "").slice(0, 200), project: { id: project.id, slug: project.slug, name: project.name } });
}

async function adminPhotoUpdate(env, body) {
  const ids = Array.isArray(body?.photoIds) ? body.photoIds.map(cleanId).filter(Boolean) : [];
  if (!ids.length || ids.length > 200) return jsonResult({ error: "photoIds required (max 200)" }, 400);

  const sets = [];
  const binds = [];
  let where = "fb_photo_id = ?";
  if (body.hidden !== undefined) {
    // Content removed on Facebook can't be restored here: it is shown again
    // only if the post comes back on Facebook, and is deleted when its
    // recovery period ends. Restore skips those photos (and deleted ones).
    if (body.hidden) sets.push("hidden = 1", "hidden_reason = COALESCE(hidden_reason, 'admin')");
    else {
      sets.push("hidden = 0", "hidden_reason = NULL");
      where += " AND removed_on_facebook_at IS NULL AND master_key IS NOT NULL";
    }
  }
  if (body.projectId !== undefined) {
    const target = await loadProject(env.DB, Number(body.projectId));
    if (!target) return jsonResult({ error: "Unknown project" }, 400);
    // project_locked: sync never moves this photo again.
    sets.push("project_id = ?", "project_locked = 1");
    binds.push(target.id);
  }
  if (body.highlight !== undefined) {
    if (typeof body.highlight !== "boolean") return jsonResult({ error: "highlight must be true or false" }, 400);
    // An admin choice is final: caption tags never change it again.
    sets.push("highlight = ?", "highlight_locked = 1");
    binds.push(body.highlight ? 1 : 0);
  }
  if (!sets.length) return jsonResult({ error: "Nothing to update" }, 400);

  let updated = 0;
  for (const id of ids) {
    let r;
    try {
      r = await env.DB
        .prepare(`UPDATE facebook_photos SET ${sets.join(", ")}, updated_at = ${NOW_SQL} WHERE ${where}`)
        .bind(...binds, id)
        .run();
    } catch (e) {
      if (body.highlight !== undefined && /no such column/i.test(String(e?.message || e))) {
        return jsonResult({ error: "Highlights need D1 migration 018" }, 409);
      }
      throw e;
    }
    if (r?.meta?.changes) {
      updated++;
      await reconcilePhoto(env, id);
    }
  }
  return jsonResult({ ok: true, updated, skipped: ids.length - updated });
}

// Configuration and token check for the admin page. Reports whether each
// secret is set, never its value.
async function adminHealth(env) {
  const pageId = configuredPageId(env);
  const appId = cleanId(env.FB_APP_ID);
  const out = {
    integrationEnabled: env.FB_INTEGRATION_ENABLED === "true",
    autoImport: autoImportEnabled(env),
    graphVersion: env.FB_GRAPH_VERSION || null,
    pageIdConfigured: !!pageId,
    appIdConfigured: !!appId,
    secrets: {
      appSecret: !!env.FB_APP_SECRET,
      verifyToken: !!env.FB_VERIFY_TOKEN,
      pageAccessToken: !!env.FB_PAGE_ACCESS_TOKEN,
    },
    token: "untested",
    page: null,
    subscription: null,
    feedSubscribed: null,
    errors: [],
  };
  if (env.FB_DISCOVERY_ENABLED === "true" && env.DB) {
    const job = await env.DB.prepare(`SELECT state, status, last_error, updated_at FROM facebook_discovery_jobs WHERE mode = 'reconcile'`).first().catch(() => null);
    let cutoff = null;
    try { cutoff = job ? JSON.parse(job.state).cutoff ?? null : null; } catch { cutoff = null; }
    out.discovery = {
      schedule: `${DISCOVERY_HOURS.map((h) => `${h}:00`).join(" and ")} ${DISCOVERY_TIMEZONE}`,
      cutoff, status: job?.status ?? null, lastError: job?.last_error ?? null,
      lastSlot: (await getState(env.DB, "discovery_last_slot").catch(() => null)) || null,
    };
  }
  if (!env.FB_PAGE_ACCESS_TOKEN) return jsonResult(out);

  // With a Page token, /me is the Page itself: this proves which Page the
  // token belongs to, and that FB_PAGE_ID names the same Page.
  try {
    const p = await graphGet(env, "me", { fields: "id,name" });
    out.page = { id: cleanId(p?.id), name: typeof p?.name === "string" ? p.name.slice(0, 200) : null };
    if (!pageId) out.token = "page-id-missing";
    else out.token = out.page.id === pageId ? "ok" : "wrong-page";
  } catch (e) {
    out.token = "error";
    out.errors.push(redact(e?.message || e, env));
    return jsonResult(out);
  }
  if (out.token !== "ok") return jsonResult(out);

  try {
    const s = await graphGet(env, `${pageId}/subscribed_apps`);
    out.subscription = (s?.data || []).slice(0, 20).map((a) => ({
      id: cleanId(a?.id),
      name: typeof a?.name === "string" ? a.name.slice(0, 200) : null,
      fields: Array.isArray(a?.subscribed_fields)
        ? a.subscribed_fields.filter((f) => typeof f === "string").slice(0, 50)
        : [],
    }));
    const ours = appId ? out.subscription.filter((a) => a.id === appId) : out.subscription;
    out.feedSubscribed = ours.some((a) => a.fields.includes("feed"));
  } catch (e) {
    out.errors.push(redact(e?.message || e, env));
  }
  if (env.FB_DISCOVERY_ENABLED === 'true') {
    out.albumAccess = 'untested';
    out.albumPhotoAccess = 'untested';
    try {
      const albums = await graphGet(env, `${pageId}/albums`, { fields: 'id', limit: 1 });
      if (!Array.isArray(albums.data)) throw new Error('Albums response missing data');
      out.albumAccess = 'ok';
      if (cleanId(albums.data[0]?.id)) {
        const photos = await graphGet(env, `${albums.data[0].id}/photos`, { fields: PHOTO_FIELDS, limit: 1 });
        if (!Array.isArray(photos.data)) throw new Error('Album photos response missing data');
        out.albumPhotoAccess = 'ok';
      } else out.albumPhotoAccess = 'no-album-to-test';
    } catch (e) { out.errors.push(redact(e.message, env)); }
  }
  return jsonResult(out);
}

// Page-level webhook registration (POST /{page-id}/subscribed_apps). Uses the
// stored Page token, so the token never has to leave Cloudflare.
async function adminSubscribe(env, body) {
  if (body?.confirm !== "SUBSCRIBE FEED") {
    return jsonResult({ error: 'Confirmation required: {"confirm":"SUBSCRIBE FEED"}' }, 400);
  }
  const pageId = configuredPageId(env);
  if (!pageId) return jsonResult({ error: "FB_PAGE_ID is not configured" }, 500);
  try {
    const r = await graphRequest(env, "POST", `${pageId}/subscribed_apps`, { subscribed_fields: "feed" });
    console.log("[facebook] page subscription updated", { success: r?.success === true });
    return jsonResult({ ok: r?.success === true });
  } catch (e) {
    return jsonResult({ error: redact(e?.message || e, env) }, 502);
  }
}

// Permanent removal, e.g. for a data-deletion request. Deletes the public copy
// and the private master, clears captions, links and webhook payloads, and
// keeps a contentless tombstone row (imported, no master) so later webhooks
// and backfills skip the photo instead of re-importing it. Only keys under
// Facebook/ are touched, so manual galleries and reviews are never affected.
const PURGE_CONFIRMATION = "PERMANENTLY DELETE";
const NOT_PURGED_SQL = `NOT (status = 'imported' AND master_key IS NULL)`;

export function isPurged(row) {
  return row?.status === "imported" && !row?.master_key;
}

async function adminPurge(env, body) {
  if (body?.confirm !== PURGE_CONFIRMATION) {
    return jsonResult({ error: `Confirmation required: {"confirm":"${PURGE_CONFIRMATION}"}` }, 400);
  }
  const db = env.DB;
  let stmt;
  if (Array.isArray(body?.photoIds)) {
    const ids = [...new Set(body.photoIds.map(cleanId).filter(Boolean))];
    if (!ids.length || ids.length > PURGE_BATCH) return jsonResult({ error: `photoIds required (max ${PURGE_BATCH})` }, 400);
    stmt = db
      .prepare(`SELECT fb_photo_id, fb_post_id FROM facebook_photos WHERE fb_photo_id IN (${ids.map(() => "?").join(",")})`)
      .bind(...ids);
  } else if (body?.postId !== undefined) {
    const postId = cleanId(body.postId);
    if (!postId) return jsonResult({ error: "Invalid postId" }, 400);
    stmt = db.prepare(`SELECT fb_photo_id, fb_post_id FROM facebook_photos WHERE fb_post_id = ?`).bind(postId);
  } else if (body?.projectId !== undefined) {
    const projectId = Number(body.projectId);
    if (!Number.isInteger(projectId) || projectId < 1) return jsonResult({ error: "Invalid projectId" }, 400);
    stmt = db
      .prepare(`SELECT fb_photo_id, fb_post_id FROM facebook_photos WHERE project_id = ? AND ${NOT_PURGED_SQL} LIMIT ?`)
      .bind(projectId, PURGE_BATCH);
  } else if (body?.all === true) {
    stmt = db
      .prepare(`SELECT fb_photo_id, fb_post_id FROM facebook_photos WHERE ${NOT_PURGED_SQL} LIMIT ?`)
      .bind(PURGE_BATCH);
  } else {
    return jsonResult({ error: "Choose photoIds, postId, projectId or all" }, 400);
  }

  const { results = [] } = await stmt.all();
  const { purged, failed, posts } = await purgePhotos(env, results, body?.postId !== undefined ? [cleanId(body.postId)] : []);
  const left = await db.prepare(`SELECT COUNT(*) AS n FROM facebook_photos WHERE ${NOT_PURGED_SQL}`).first();
  console.log("[facebook] purge", { purged, posts });
  return jsonResult({ ok: failed === 0, purged, failed, posts, remainingFacebookPhotos: left?.n || 0 });
}

async function purgePhotos(env, results, extraPostIds = [], reason = "deleted on request") {
  const db = env.DB;
  const posts = new Set(extraPostIds.filter(Boolean));
  let purged = 0;
  let failed = 0;
  for (const r of results) {
    const id = cleanId(r.fb_photo_id);
    if (!id) continue;
    // One failing photo must not stop the rest; it is retried next run
    // (its row still has a master_key, so it is selected again).
    try {
    // Every possible key for this photo, so a master stranded by a failed
    // import is removed too. Public objects are deleted only if this module
    // wrote them.
    for (const ext of Object.values(EXT_BY_TYPE)) {
      const key = `${FACEBOOK_PREFIX}${id}.${ext}`;
      const pub = await env.GALLERY_BUCKET.head(key);
      if (pub && pub.customMetadata?.source === "facebook") await env.GALLERY_BUCKET.delete(key);
      await env.PRIVATE_BUCKET.delete(key);
    }
    await db
      .prepare(
        `UPDATE facebook_photos
            SET status = 'imported', hidden = 1, project_locked = 1, master_key = NULL, public_key = NULL,
                content_type = NULL, bytes = NULL, width = NULL, height = NULL, caption = NULL,
                fb_created_time = NULL, permalink = NULL, album_id = NULL, album_name = NULL,
                hidden_reason = 'deleted', purge_after = NULL,
                last_error = ?, updated_at = ${NOW_SQL}
          WHERE fb_photo_id = ?`
      )
      .bind(reason, id)
      .run();
    if (r.fb_post_id) posts.add(r.fb_post_id);
    purged++;
    } catch (e) {
      failed++;
      console.error("[facebook] purge failed for one photo; will retry", redact(e?.message || e, env));
    }
  }

  const ids = results.map((r) => r.fb_photo_id);
  // A paused traversal must not retain a deleted post's captions or links.
  // Invalidate its writer lease before replacing its checkpoint, so an older
  // in-flight response cannot put the scrubbed text back into the queue.
  const jobs = (await db.prepare('SELECT mode,state FROM facebook_discovery_jobs').all()).results || [];
  for (const job of jobs) {
    const state = JSON.parse(job.state);
    state.tasks = state.tasks.filter(task => !(task.edge === 'photo' && ids.includes(task.id)));
    for (const task of state.tasks) if (posts.has(task.post?.id)) task.post = { ...task.post, message: '', permalink_url: null };
    for (const postId of posts) if (state.contexts?.[postId]) state.contexts[postId] = { ...state.contexts[postId], message: '', permalink_url: null };
    if (JSON.stringify(state) !== job.state) await db.prepare('UPDATE facebook_discovery_jobs SET state=?,lease_token=NULL,lease_until=0 WHERE mode=?').bind(JSON.stringify(state), job.mode).run();
  }
  for (const postId of posts) {
    await db.batch([
      db
        .prepare(`UPDATE facebook_posts SET message = NULL, permalink = NULL, updated_at = ${NOW_SQL} WHERE fb_post_id = ?`)
        .bind(postId),
      db.prepare(`UPDATE facebook_webhook_events SET payload = '{}', discovery_state = NULL, updated_at = ${NOW_SQL} WHERE post_id = ?`).bind(postId),
    ]);
  }
  for (const id of ids) {
    await db
      .prepare(`UPDATE facebook_webhook_events SET payload = '{}', discovery_state = NULL, updated_at = ${NOW_SQL} WHERE photo_id = ?`)
      .bind(id)
      .run();
  }

  return { purged, failed, posts: posts.size };
}

// Re-queue failed events and retry a few failed photos right away.
async function adminRetry(env) {
  const db = env.DB;
  if (env.FB_DISCOVERY_ENABLED === 'true') await db.prepare("UPDATE facebook_discovery_jobs SET status='pending',attempts=0,next_attempt_at=0 WHERE last_error IS NOT NULL AND lease_until < ?").bind(Date.now()).run();
  const ev = await db
    .prepare(
      `UPDATE facebook_webhook_events SET status = 'retry', attempts = 0, updated_at = ${NOW_SQL}
        WHERE status = 'failed'`
    )
    .run();

  const { results = [] } = await db
    .prepare(`SELECT fb_photo_id, fb_post_id, project_id FROM facebook_photos WHERE status = 'failed' LIMIT 5`)
    .all();
  const budget = newBudget();
  let requeuedPhotos = 0;
  for (const r of results) {
    try {
      const photo = await graphGet(env, r.fb_photo_id, { fields: PHOTO_FIELDS }, budget);
      const projectId = r.project_id || (await getRecentProject(env)).id;
      const out = await importPhoto(env, photo, {
        context: { postId: r.fb_post_id },
        projectId,
        source: "webhook",
        budget,
        // Retries only re-run photos that were already claimed (they passed the
        // gate then); skip/later decisions made since still block them.
        reviewMode: "live",
      });
      if (out.imported) requeuedPhotos++;
    } catch (e) {
      if (e instanceof BudgetExhausted) break;
      // Still failed; the error is stored on the row for the overview.
    }
  }
  return jsonResult({ ok: true, requeuedEvents: ev?.meta?.changes || 0, requeuedPhotos });
}

// --- cron sweeper ---------------------------------------------------------

// Album/post discovery uses the existing photo claim, storage and visibility
// functions. Nothing in preview calls importPhoto, restoreReturned or setState.
function albumTargets(projects, manuals) {
  const byIdentity = new Map();
  for (const manual of manuals) {
    byIdentity.set(manual.prefix, { value: `manual:${manual.prefix}`, name: manual.name,
      category: manual.prefix.split('/')[0], prefix: manual.prefix, source: 'manual' });
  }
  for (const project of projects) {
    if (project.kind !== 'project') continue;
    const prefix = project.linked_prefix || null;
    const identity = prefix || `project:${project.id}`;
    if (project.hidden) { if (prefix) byIdentity.delete(prefix); continue; }
    byIdentity.set(identity, { value: `project:${project.id}`, name: project.name, id: project.id,
      slug: project.slug, category: prefix?.split('/')[0] || project.category, prefix, source: prefix ? 'linked' : 'facebook' });
  }
  return [...byIdentity.values()];
}

async function readAlbumTargets(env) {
  const projects = await env.DB.prepare("SELECT id,slug,name,kind,category,linked_prefix,hidden FROM facebook_projects WHERE kind='project'").all();
  return albumTargets(projects.results || [], await listManualProjects(env));
}

async function discoveryProject(env, photo, task, context, dryRun, mappings, targets) {
  const album = task.album || photo.album;
  const albumId = cleanId(album?.id);
  const mapping = albumId ? mappings?.[albumId] : undefined;
  if (mapping === 'exclude') return { action: 'exclude', name: 'Excluded', reason: 'admin' };
  if (mapping === 'recent') {
    if (dryRun) return { id: null, name: RECENT_NAME, reason: 'admin', action: 'recent' };
    const recent = await getRecentProject(env);
    await env.DB.prepare('INSERT INTO facebook_album_mappings(album_id,project_id,locked) VALUES (?,?,1) ON CONFLICT(album_id) DO UPDATE SET project_id=excluded.project_id,locked=1').bind(albumId, recent.id).run();
    return { ...recent, reason: 'admin', action: 'recent' };
  }
  if (mapping !== undefined) {
    let project;
    if (/^project:\d+$/.test(mapping)) project = await env.DB.prepare('SELECT id,slug,name FROM facebook_projects WHERE id = ?').bind(Number(mapping.slice(8))).first();
    else if (mapping.startsWith('manual:')) {
      const manual = (await listManualProjects(env)).find(p => p.prefix === mapping.slice(7));
      if (manual) project = dryRun ? { id: null, name: manual.name } : await getOrCreateLinkedProject(env, manual.prefix, manual.name, 'admin');
    }
    if (!project) throw new Error('Album mapping target no longer exists');
    if (!dryRun) await env.DB.prepare('INSERT INTO facebook_album_mappings(album_id,project_id,locked) VALUES (?,?,1) ON CONFLICT(album_id) DO UPDATE SET project_id=excluded.project_id, locked=1').bind(albumId, project.id).run();
    return { ...project, reason: 'admin', action: 'reuse', destination: mapping };
  }
  if (albumId) {
    const mapped = await env.DB.prepare('SELECT p.id,p.slug,p.name FROM facebook_album_mappings m JOIN facebook_projects p ON p.id=m.project_id WHERE m.album_id=?').bind(albumId).first();
    if (mapped) return { ...mapped, reason: 'album', action: 'reuse' };
    const prior = await env.DB.prepare('SELECT id,slug,name FROM facebook_projects WHERE fb_album_id=?').bind(albumId).first();
    if (prior) return { ...prior, reason: 'album', action: 'reuse' };
    const name = String(album?.name || '').trim();
    const match = classifyAlbum(name, await targets(), GENERIC_WORDS);
    const fallback = async (reason, candidates = []) => dryRun
      ? { id: null, name: RECENT_NAME, reason, action: 'recent', candidates }
      : { ...(await getRecentProject(env)), reason, action: 'recent' };
    if (match.kind === 'branding' && mappings !== null) {
      // Branding albums are inappropriate for a construction portfolio.
      return { action: 'exclude', name: 'Excluded', reason: 'branding-album' };
    }
    if (match.kind === 'exact') {
      const m = match.candidates[0];
      const p = m.id ? m : dryRun ? { id: null, name: m.name } : await getOrCreateLinkedProject(env, m.prefix, m.name, 'auto');
      if (!dryRun) await env.DB.prepare('INSERT OR IGNORE INTO facebook_album_mappings(album_id,project_id) VALUES (?,?)').bind(albumId, p.id).run();
      return { ...p, reason: 'album-match', action: m.id ? 'reuse' : 'link', destination: m.value };
    }
    // Live discovery (no explicit mappings): same album rules as new posts.
    if (mappings === null) {
      const d = albumDestination(name, await targets());
      if (d.kind === 'hold') return { id: null, name, reason: d.reason, action: 'hold', candidates: d.candidates };
      if (d.kind === 'create') {
        return dryRun ? { id: null, name, reason: 'album', action: 'create' }
          : { ...(await createProject(env, { name, albumId, reason: 'album', category: context.category || 'projects' })), reason: 'album', action: 'create' };
      }
    }
    if (match.kind === 'review') return await fallback('review-album', match.candidates);
    if (match.kind === 'unmatched' && significantName(name) && /\b(deck|kitchen|bath|bathroom|remodel|garage|addition|porch|roof|basement|house|home|barn|build|construction|cabinets|furniture)\b/i.test(name)) {
      return dryRun ? { id: null, name, reason: 'album', action: 'create' }
        : { ...(await createProject(env, { name, albumId, reason: 'album', category: context.category || 'projects' })), reason: 'album', action: 'create' };
    }
    if (match.kind === 'unmatched') return await fallback('ambiguous-album');
  }
  return await assignProject(env, { context, photos: [], photoCount: 1, dryRun });
}

const PREVIEW_STEPS = 4;
const PREVIEW_GRAPH_MS = 8000;
const PREVIEW_INVENTORY_PAGE_SIZE = 200;

// Inventory is a separate read-only phase. Each request lists at most one R2
// page so gallery size cannot add unbounded subrequests to a Graph batch.
async function previewInventoryPage(env, state) {
  const report = { albums: [], posts: [], photos: [], errors: [], duplicateCandidates: [], complete: false, nextState: state };
  const { root, cursor } = state.previewInventory;
  if (!Number.isInteger(root) || root < 0 || root >= MANUAL_PROJECT_ROOTS.length ||
      !(cursor === null || (typeof cursor === 'string' && cursor.length > 0 && cursor.length <= 4096))) {
    throw new Error('Invalid preview inventory continuation');
  }
  try {
    const page = await env.GALLERY_BUCKET.list({
      prefix: MANUAL_PROJECT_ROOTS[root], cursor: cursor ?? undefined,
      limit: PREVIEW_INVENTORY_PAGE_SIZE, include: ['customMetadata'],
    });
    if (page.truncated && (!page.cursor || page.cursor === cursor)) throw new Error('R2 inventory cursor did not advance');
    for (const object of page.objects) {
      const ids = new Set([cleanId(object.customMetadata?.fbPhotoId), cleanId(object.key.split('/').pop()?.replace(/\.[^.]+$/, ''))]);
      ids.delete(null);
      for (const id of ids) if (id) report.duplicateCandidates.push({ id, key: object.key });
    }
    state.previewInventory = page.truncated ? { root, cursor: page.cursor } : { root: root + 1, cursor: null };
    report.complete = state.previewInventory.root === MANUAL_PROJECT_ROOTS.length;
    report.coveragePhase = report.complete ? 'complete' : 'manual-inventory';
    if (report.complete) {
      // Keep coverage warnings attached to the final batch, even if the caller
      // paused and resumed during the manual gallery inventory.
      report.warnings = Array.isArray(state.previewWarnings)
        ? state.previewWarnings.filter(w => typeof w === 'string').map(w => redact(w, env))
        : [];
      report.partial = report.warnings.length > 0;
    }
  } catch {
    report.coveragePhase = 'manual-inventory';
    report.partial = true;
    report.errors.push({ task: 'Manual gallery inventory', error: 'R2 listing failed. Resume to retry the same page.' });
  }
  return report;
}

const previewProposal = project => ({
  name: project.name, reason: project.reason, action: project.action, candidates: project.candidates || [],
  destination: project.destination || (project.id ? `project:${project.id}` : null),
});

async function runDiscoveryBatch(env, state, { dryRun, source = 'backfill', mappings = null, budget = newBudget(24), renew, maxSteps = PREVIEW_STEPS, reviewMode = 'historical' }) {
  if (dryRun && !state.tasks.length && state.previewInventory) return previewInventoryPage(env, state);
  const signal = dryRun ? AbortSignal.timeout(PREVIEW_GRAPH_MS) : null;
  const deadline = dryRun ? Date.now() + PREVIEW_GRAPH_MS : Infinity;
  const graph = (path, params, b) => graphRequest(env, 'GET', path, params, b, signal);
  let availableTargets;
  // A write batch can create a project; later albums must see that project
  // before proposing another one with the same name.
  const targets = () => dryRun ? (availableTargets ||= readAlbumTargets(env)) : readAlbumTargets(env);
  const report = await discoveryBatch(state, {
    graph, version: env.FB_GRAPH_VERSION, budget, renew,
    ...(dryRun ? { maxSteps, canContinue: () => Date.now() < deadline, review: true } : {}),
    visit: async (photo, task, cutoff, b) => {
      let existing = await getPhotoRow(env.DB, photo.id);
      const context = { postId: cleanId(task.post?.id), message: task.post?.message || photo.name || task.album?.description || '', createdTime: toIso(task.post?.created_time) || toIso(photo.created_time), permalink: task.post?.permalink_url || photo.link || null };
      const tags = liveTags(task.post?.message || photo.name || '', reviewMode);
      context.live = reviewMode === 'live';
      context.category = tags.category;
      context.highlight = tags.highlight;
      const date = toIso(photo.created_time);
      if (cutoff && (!date || date < cutoff)) return { outcome: 'outside-cutoff', project: null };
      if (!dryRun && source === 'webhook' && existing?.removed_on_facebook_at && task.post?.is_published === true && task.post?.is_hidden !== true) {
        await restoreReturned(env, [photo.id]);
        existing = await getPhotoRow(env.DB, photo.id);
      }
      // Discovery alone cannot undo admin suppression or a Facebook removal.
      // The existing explicit republish webhook path remains authoritative.
      if (existing && (existing.hidden || existing.removed_on_facebook_at || isPurged(existing))) return { outcome: 'suppressed', project: null };
      if (existing?.status === 'importing') throw new Error('Photo is claimed by an unfinished import; retry after stale-claim recovery');
      if (existing && existing.status !== 'failed') {
        let improved = null;
        if (!existing.project_locked && task.post) {
          const current = await loadProject(env.DB, existing.project_id);
          if (current?.kind === 'recent') {
            const proposal = await discoveryProject(env, photo, task, context, true, mappings, targets);
            if (proposal.action !== 'recent' && proposal.action !== 'exclude') {
              improved = dryRun ? proposal : await discoveryProject(env, photo, task, context, false, mappings, targets);
              if (!dryRun) {
                await env.DB.prepare('UPDATE facebook_photos SET project_id=? WHERE fb_photo_id=? AND project_locked=0').bind(improved.id, photo.id).run();
                existing.project_id = improved.id;
                await reconcilePhoto(env, photo.id);
              }
            }
          }
        }
        if (!dryRun && context.postId) {
          if (!existing.fb_post_id) await env.DB.prepare('UPDATE facebook_photos SET fb_post_id=? WHERE fb_photo_id=? AND fb_post_id IS NULL').bind(context.postId, photo.id).run();
          await refreshPostText(env.DB, task.post);
          await env.DB.prepare(`INSERT INTO facebook_posts(fb_post_id,page_id,message,created_time,permalink,project_id,grouping_reason,source) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(fb_post_id) DO UPDATE SET message=excluded.message,permalink=excluded.permalink`).bind(context.postId, state.pageId, String(task.post?.message || "").slice(0, 5000), context.createdTime, context.permalink, existing.project_id, 'existing-photo', source).run();
        }
        return { outcome: 'existing', project: improved ? previewProposal(improved) : null };
      }
      if (isBrandingPhoto({ album: photo.album || task.album })) return { outcome: 'excluded', project: { name: 'Excluded', reason: 'branding-album', action: 'exclude' } };
      const albumIds = [task.album?.id, photo.album?.id].filter(Boolean);
      if (albumIds.some(id => mappings?.[id] === 'exclude')) return { outcome: 'excluded', project: { name: 'Excluded', reason: 'admin', action: 'exclude' } };
      // Per-photo review gate (preview and import alike), before any project
      // is chosen or created: unreviewed, "later" and "skip" photos stay out.
      const gated = await reviewGate(env, photo.id, { mode: reviewMode });
      if (gated) return { outcome: 'excluded', project: { name: 'Excluded', reason: gated, action: 'exclude' } };
      const locked = existing?.project_locked && existing.project_id ? await loadProject(env.DB, existing.project_id) : null;
      const project = locked ? { ...locked, reason: 'admin', action: 'reuse' } : await discoveryProject(env, photo, task, context, dryRun, mappings, targets);
      if (project.action === 'exclude') return { outcome: 'excluded', project };
      if (project.action === 'hold') {
        if (!dryRun && reviewMode === 'live') await holdForReview(env.DB, { ...photo, album: photo.album || task.album }, project, context);
        return { outcome: 'held', project: previewProposal(project) };
      }
      const best = pickLargestImage(photo.images);
      if (!best) throw new Error('Photo has no downloadable image');
      assertFacebookCdnUrl(best.source);
      if (dryRun) return { outcome: 'new', project: previewProposal(project), createdTime: date };
      if (context.postId) await env.DB.prepare(`INSERT INTO facebook_posts(fb_post_id,page_id,message,created_time,permalink,project_id,grouping_reason,source) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(fb_post_id) DO UPDATE SET message=excluded.message, permalink=excluded.permalink`).bind(context.postId, state.pageId, String(task.post?.message || "").slice(0, 5000), context.createdTime, context.permalink, project.id, project.reason, source).run();
      await renew?.();
      const result = await importPhoto(env, { ...photo, album: photo.album || task.album }, { context: { ...context, message: task.post?.message || "" }, projectId: project.id, source, budget: b, reviewMode });
      if (!result.imported && String(result.reason || '').startsWith('review-')) return { outcome: 'excluded', project: { name: 'Excluded', reason: result.reason, action: 'exclude' } };
      return { outcome: result.imported ? 'imported' : 'existing', project: { name: project.name, reason: project.reason, action: project.action } };
    },
  });
  if (dryRun) {
    const previous = state.previewCoverage;
    const progress = { postPages: 0, postsReturned: 0, postsUnknownAuthor: 0, postsVerified: 0 };
    for (const key of Object.keys(progress)) {
      const count = previous?.[key];
      progress[key] = (Number.isSafeInteger(count) && count >= 0 ? count : 0)
        + (key === 'postsVerified' ? report.posts.length : report.coverage[key]);
    }
    state.previewCoverage = progress;
    report.warnings = [];
    if (report.complete) {
      if (!progress.postPages) report.warnings.push('No post pages were verified.');
      else if (!progress.postsVerified && !progress.postsUnknownAuthor) {
        const known = await env.DB.prepare('SELECT 1 FROM facebook_posts WHERE page_id=? LIMIT 1').bind(state.pageId).first();
        if (known) report.warnings.push('Meta returned no verified Page posts, but the website has a previously imported post. Post coverage is unverified.');
      }
      if (progress.postsUnknownAuthor) report.warnings.push(`${progress.postsUnknownAuthor} post observation(s) did not have a verifiable author and were skipped.`);
    }
    report.partial = report.errors.length > 0 || report.warnings.length > 0;
    report.coveragePhase = 'facebook';
    if (report.complete) {
      state.previewInventory = { root: 0, cursor: null };
      state.previewWarnings = report.warnings;
      report.complete = false;
      report.coveragePhase = 'manual-inventory';
    }
  }
  report.errors = report.errors.map(e => ({ ...e, error: redact(e.error, env) }));
  return report;
}

export async function runFacebookDiscovery(env, input = {}, { mode = 'history', now = new Date(), budget = newBudget(24) } = {}) {
  const pageId = configuredPageId(env);
  if (!pageId || !env.DB) return jsonResult({ error: 'Missing Facebook discovery configuration' }, 500);
  const dryRun = input.dryRun !== false;
  try {
    if (JSON.stringify(input).length > 240000) throw new Error('Discovery request too large');
    const mappings = input.mappings || {};
    if (typeof mappings !== 'object' || Array.isArray(mappings) || Object.keys(mappings).length > 500) throw new Error('Invalid album mappings');
    for (const [id, target] of Object.entries(mappings)) if (!ID_RE.test(id) || typeof target !== 'string' || target.length > 300 || !((target === 'recent' || target === 'exclude') || /^project:\d+$/.test(target) || target.startsWith('manual:'))) throw new Error('Invalid album mapping');
    if (dryRun) {
      const state = input.state ? validateDiscovery(input.state, pageId) : initialDiscovery(pageId);
      return jsonResult(await runDiscoveryBatch(env, state, { dryRun: true, mappings, maxSteps: input.singleStep === true ? 1 : PREVIEW_STEPS }));
    }
    if (mode === 'history' && input.authorizeHistorical !== true) return jsonResult({ error: 'Historical import requires explicit authorization' }, 400);
    const stamp = now.toISOString();
    const time = now.getTime();
    const token = crypto.randomUUID();
    const initial = initialDiscovery(pageId, mode === 'reconcile' ? stamp : null);
    await env.DB.prepare(`INSERT OR IGNORE INTO facebook_discovery_jobs(mode,state,updated_at) VALUES (?,?,?)`).bind(mode, JSON.stringify(initial), stamp).run();
    const claim = await env.DB.prepare(`UPDATE facebook_discovery_jobs SET lease_token=?,lease_until=? WHERE mode=? AND lease_until < ? AND next_attempt_at <= ?`).bind(token, time + 300000, mode, time, time).run();
    if (!claim.meta.changes) return jsonResult({ busy: true, complete: false, photos: [], albums: [], posts: [], errors: [] });
    const renew = async () => {
      const changed = await env.DB.prepare('UPDATE facebook_discovery_jobs SET lease_until=? WHERE mode=? AND lease_token=?').bind(Date.now() + 300000, mode, token).run();
      if (!changed.meta.changes) throw new Error('Discovery lease lost');
    };
    try {
      const job = await env.DB.prepare('SELECT mode,state,status,attempts,last_error,updated_at FROM facebook_discovery_jobs WHERE mode=? AND lease_token=?').bind(mode, token).first();
      await env.DB.prepare(`UPDATE facebook_photos SET status='failed',last_error='stale import' WHERE status='importing' AND updated_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-15 minutes')`).run();
      let state = validateDiscovery(JSON.parse(job.state), pageId);
      if (input.restart === true || job.status === 'complete') {
        // The reconciliation cutoff is permanent; resetting a scan never widens
        // the authorized time range to include historical archive content.
        state = initialDiscovery(pageId, state.cutoff);
      }
      if (job.status === 'failed' && !input.retry) return jsonResult({ error: 'Discovery failed; review the error and explicitly retry', lastError: job.last_error }, 409);
      // An album-discovered photo may later appear on a hidden post. Check a
      // bounded rotating set of already imported objects as well as new uploads.
      let verificationError = null;
      if (mode === 'reconcile') {
        try { await verifyDiscoveredPhotos(env, budget); }
        catch (e) { verificationError = { task: 'verify-existing-photos', error: redact(e.message, env) }; }
      }
      // History imports need an explicit "import" decision per photo; scheduled
      // reconciliation (future uploads after its own cutoff) uses the live rule.
      const report = await runDiscoveryBatch(env, state, { dryRun: false, mappings: mode === 'history' ? mappings : null, renew, budget, reviewMode: mode === 'reconcile' ? 'live' : 'historical' });
      if (verificationError) report.errors.push(verificationError);
      for (const album of report.albums) await env.DB.prepare('INSERT INTO facebook_albums(album_id,name,description,created_time,updated_time) VALUES (?,?,?,?,?) ON CONFLICT(album_id) DO UPDATE SET name=excluded.name,description=excluded.description,updated_time=excluded.updated_time').bind(album.id, album.name, album.description, album.created_time, album.updated_time).run();
      const attempts = report.errors.length ? job.attempts + 1 : 0;
      const delay = report.errors.length ? Math.min(21600000, 60000 * 2 ** Math.min(attempts, 8)) + Math.floor(Math.random() * 10000) : mode === 'reconcile' && report.complete ? 21600000 : 0;
      await env.DB.prepare(`UPDATE facebook_discovery_jobs SET state=?, status=?, attempts=?, next_attempt_at=?, last_error=?, updated_at=? WHERE mode=? AND lease_token=?`).bind(JSON.stringify(state), attempts >= 5 ? 'failed' : report.complete ? 'complete' : 'pending', attempts, time + delay, report.errors[0]?.error || null, stamp, mode, token).run();
      if (mode === 'history') await setState(env.DB, 'last_backfill_at', stamp);
      if (report.photos.some(p => p.outcome === 'imported')) await setState(env.DB, 'last_success_at', stamp);
      return jsonResult(report);
    } finally {
      await env.DB.prepare('UPDATE facebook_discovery_jobs SET lease_token=NULL,lease_until=0 WHERE mode=? AND lease_token=?').bind(mode, token).run();
    }
  } catch (e) { return jsonResult({ error: redact(e.message, env) }, 400); }
}

async function verifyDiscoveredPhotos(env, budget) {
  const after = await getState(env.DB, 'discovery_verify_after') || '';
  const { results = [] } = await env.DB.prepare(`SELECT fb_photo_id,fb_post_id FROM facebook_photos WHERE status='imported' AND master_key IS NOT NULL AND removed_on_facebook_at IS NULL AND fb_photo_id > ? ORDER BY fb_photo_id LIMIT 2`).bind(after).all();
  for (const row of results) {
    if (budget.remaining < 5) break;
    const target = row.fb_post_id ? { item: 'post', post_id: row.fb_post_id } : { item: 'photo', photo_id: row.fb_photo_id };
    await handleRemoval(env, { ...target, verb: 'remove', source: 'reconcile' }, budget);
    await setState(env.DB, 'discovery_verify_after', row.fb_photo_id);
  }
  if (!results.length) await setState(env.DB, 'discovery_verify_after', '');
}

export async function handleFacebookScheduled(env, { now = new Date() } = {}) {
  if (!env.DB) return null;
  await runRetention(env, { now });
  if (!autoImportEnabled(env)) {
    // Removals still take content down while imports are paused.
    const summary = await processPendingEvents(env, { limit: CRON_BATCH, removalsOnly: true });
    if (summary.processed) console.log("[facebook] cron processed removals", summary);
    return null;
  }

  // Recover rows stranded by an evicted isolate.
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE facebook_webhook_events SET status = 'retry', updated_at = ${NOW_SQL}
        WHERE status = 'processing'
          AND updated_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-15 minutes')`
    ),
    env.DB.prepare(
      `UPDATE facebook_photos SET status = 'failed', last_error = 'stale import', updated_at = ${NOW_SQL}
        WHERE status = 'importing'
          AND updated_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-15 minutes')`
    ),
  ]);

  const summary = await processPendingEvents(env, { limit: CRON_BATCH, budget: newBudget(20) });
  if (summary.processed) console.log("[facebook] cron processed", summary);
  if (env.FB_DISCOVERY_ENABLED === 'true') {
    // The cutoff is normally recorded at activation (admin discovery-start);
    // this only records one if that step was missed. It never changes it.
    await ensureDiscoveryCutoff(env, now);
    // Reconciliation (a fallback for missed webhooks and album-only photos)
    // runs only in the scheduled slots, once per slot. Webhooks stay immediate.
    const slot = discoverySlot(now);
    if (slot && (await getState(env.DB, "discovery_last_slot")) !== slot) {
      await setState(env.DB, "discovery_last_slot", slot);
      await runFacebookDiscovery(env, { dryRun: false }, { mode: 'reconcile', now, budget: newBudget(20) });
    }
  }
  return summary;
}

// --- discovery schedule and cutoff -----------------------------------------
// Twice daily in the owner's time zone; DST is handled by Intl. The hourly
// cron (17 * * * *) fires inside each slot hour, so runs start at 12:17 and
// 18:17 local time. A trigger at minute 0 can be added in the dashboard later
// without code changes (the slot is still run once).
export const DISCOVERY_TIMEZONE = "America/Chicago";
export const DISCOVERY_HOURS = Object.freeze([12, 18]);

/** The slot key ("2026-11-22 12:00 America/Chicago") when now falls in a discovery hour, else null. */
export function discoverySlot(now, timeZone = DISCOVERY_TIMEZONE, hours = DISCOVERY_HOURS) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
      .formatToParts(now).map((p) => [p.type, p.value])
  );
  const hour = Number(parts.hour);
  return hours.includes(hour) ? `${parts.year}-${parts.month}-${parts.day} ${String(hour).padStart(2, "0")}:00 ${timeZone}` : null;
}

/**
 * Creates the scheduled-reconcile job with cutoff = now if it doesn't exist.
 * Photos created before the cutoff are never imported by reconciliation, and
 * an existing cutoff is never moved. Returns { cutoff, created }.
 */
export async function ensureDiscoveryCutoff(env, now = new Date()) {
  const pageId = configuredPageId(env);
  if (!pageId || !env.DB) return { cutoff: null, created: false };
  const stamp = now.toISOString();
  const ins = await env.DB
    .prepare(`INSERT OR IGNORE INTO facebook_discovery_jobs (mode, state, updated_at) VALUES ('reconcile', ?, ?)`)
    .bind(JSON.stringify(initialDiscovery(pageId, stamp)), stamp)
    .run();
  const row = await env.DB.prepare(`SELECT state FROM facebook_discovery_jobs WHERE mode = 'reconcile'`).first();
  let cutoff = null;
  try { cutoff = JSON.parse(row?.state || "{}").cutoff ?? null; } catch { cutoff = null; }
  if (ins?.meta?.changes) console.log("[facebook] discovery cutoff recorded", { cutoff });
  return { cutoff, created: !!ins?.meta?.changes };
}

export const DISCOVERY_START_CONFIRMATION = "START DISCOVERY";
async function adminDiscoveryStart(env, request, body) {
  const type = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return jsonResult({ error: "JSON body required" }, 415);
  if (env.FB_DISCOVERY_ENABLED !== "true") return jsonResult({ error: "Automatic discovery is switched off" }, 403);
  if (body?.confirm !== DISCOVERY_START_CONFIRMATION) return jsonResult({ error: `Confirmation required: {"confirm":"${DISCOVERY_START_CONFIRMATION}"}` }, 400);
  const r = await ensureDiscoveryCutoff(env, new Date());
  if (!r.cutoff) return jsonResult({ error: "Discovery cutoff could not be recorded" }, 500);
  return jsonResult({ ok: true, ...r, schedule: `${DISCOVERY_HOURS.map((h) => `${h}:00`).join(" and ")} ${DISCOVERY_TIMEZONE}` });
}
