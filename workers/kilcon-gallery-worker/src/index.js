/**
 * Welcome to Cloudflare Workers! This is your first worker.
 *
 * - Run "npm run dev" in your terminal to start a development server
 * - Open a browser tab at http://localhost:8787/ to see your worker in action
 * - Run "npm run deploy" to publish your worker
 *
 * Learn more at https://developers.cloudflare.com/workers/
 */

import {
  handleFacebookWebhook,
  handleFacebookScheduled,
  runFacebookBackfill,
  handleFacebookAdmin,
  listFacebookProjects,
  listFacebookHighlights,
  getFacebookProject,
  getLinkedFacebookGallery,
  runRetention,
} from "./facebook.js";
import {
  REVIEWS_PHOTO_PREFIX,
  REVIEW_ID_RE,
  getReview,
  putReview,
  listReviews,
  listReviewsBounded,
  deleteReview,
  savePhoto,
  photoResponse,
  reviewPhotoKey,
  runReviewMigration,
} from "./reviewPrivacy.js";
import { validateImageFile, readBoundedFormData, isSafeUploadKey } from "./imageValidation.js";
import { serveFacebookImage, facebookThumbUrl } from "./facebook-image.js";
import { timingSafeEqualStrings } from "./timing-safe.js";
import { IMAGE_EXT, ALLOWED_ROOTS, sanitizePrefix, sanitizeKey, isLiveObject } from "./gallery-keys.js";
import { galleryLock, GalleryMutationLock } from "./gallery-mutations.js";

// Durable Object class (wrangler.toml GALLERY_LOCK): serializes admin gallery writes.
export { GalleryMutationLock };

// Facebook sync ships disabled. Until FB_INTEGRATION_ENABLED = "true", every
// Facebook route 404s, public galleries never query D1, and cron only runs
// already-due retention deletes.
function fbEnabled(env) {
  return env.FB_INTEGRATION_ENABLED === "true";
}

async function checkRateLimit(limiter, key) {
  try {
    const { success } = await limiter.limit({ key });
    return success;
  } catch (e) {
    console.error("[rateLimit] binding error:", e);
    return true; // fail open
  }
}

// --- Admin token helpers (must match createAdminToken) -----------------

function base64urlToUint8Array(base64url) {
  const base64 =
    base64url.replace(/-/g, "+").replace(/_/g, "/") +
    "===".slice((base64url.length + 3) % 4);

  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  return bytes;
}

function uint8ArrayToBase64url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }

  const base64 = btoa(binary);
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function signPayloadB64(payloadB64, secret) {
  const encoder = new TextEncoder();

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payloadB64));
  return uint8ArrayToBase64url(new Uint8Array(sig));
}

async function verifyAdminToken(token, secret, sessionVersion) {
  if (!token || !secret) return false;

  const parts = token.split(".");
  if (parts.length !== 2) return false;

  const payloadB64 = parts[0];
  const sigB64 = parts[1];

  // Compute expected signature
  let expectedSigB64;
  try {
    expectedSigB64 = await signPayloadB64(payloadB64, secret);
  } catch {
    return false;
  }

  // Constant-time compare of digests: neither content nor length leaks.
  if (!(await timingSafeEqualStrings(expectedSigB64, sigB64))) return false;

  // validate payload
  try {
    const payloadBytes = base64urlToUint8Array(payloadB64);
    const json = new TextDecoder().decode(payloadBytes);
    const payload = JSON.parse(json);

    const nowSeconds = Math.floor(Date.now() / 1000);

    if (typeof payload.exp !== "number" || payload.exp < nowSeconds) {
      return false;
    }

    if (typeof payload.iat === "number" && payload.iat > nowSeconds + 60) {
      return false;
    }

    // New: require matching session version
    if (typeof payload.ver !== "string" || payload.ver !== sessionVersion) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

const PROD_ORIGINS = ["https://kilcon.work"];
// `astro dev` (localhost:4321) is trusted only by a local `wrangler dev` Worker
// (npm run dev:gallery-worker), which passes --var ALLOW_DEV_ORIGINS:true.
// Production never sets that variable, so it never trusts a localhost origin.
// (A hostname check can't tell them apart: wrangler dev rewrites request.url
// to the route host, kilcon.work.)
const DEV_ORIGINS = ["http://localhost:4321", "http://127.0.0.1:4321"];
// Requests that arrived while ALLOW_DEV_ORIGINS was "true", marked once in
// fetch() so json() and redirectReviews() need no env parameter.
const DEV_ORIGIN_REQUESTS = new WeakSet();

function allowedOrigins(request) {
  return request && DEV_ORIGIN_REQUESTS.has(request) ? [...PROD_ORIGINS, ...DEV_ORIGINS] : PROD_ORIGINS;
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
};

function json(obj, status = 200, request) {
  const origin = request?.headers.get("Origin") || "";
  const allow = allowedOrigins(request).includes(origin) ? origin : "https://kilcon.work";

  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": allow,
      "Access-Control-Allow-Credentials": "true",
      ...SECURITY_HEADERS,
    },
  });
}

// Opaque R2 list cursor echoed back by the admin client (bounded, no controls).
// R2 does not document the cursor alphabet, so accept any visible ASCII.
const R2_CURSOR_RE = /^[\x21-\x7e]{1,1024}$/;
const MAX_REVIEW_PHOTO_BYTES = 15 * 1024 * 1024;
// Whole review form (photo + text fields + multipart overhead).
const MAX_REVIEW_REQUEST_BYTES = 16 * 1024 * 1024;
// Admin gallery uploads. Per file: same ceiling as Facebook imports
// (MAX_IMAGE_BYTES in facebook.js), well above phone-camera JPEGs. Per request:
// two maximum files, which keeps a parsed body well inside the 128 MB isolate
// limit. The admin upload page batches files to stay under it.
const MAX_GALLERY_UPLOAD_FILE_BYTES = 25 * 1024 * 1024;
const MAX_GALLERY_UPLOAD_REQUEST_BYTES = 50 * 1024 * 1024;
const MAX_GALLERY_UPLOAD_FILES = 50;
// R2 operation budgets per HTTP request. A single list() returns at most 1,000
// keys; these caps also bound how many list/get/put/delete calls one request
// can make as the bucket grows.
// Public/admin category lists: project folders scanned per category root.
const MAX_LIST_PROJECT_FOLDERS = 200;
// Folder-listing calls per project-list request (each returns up to 1,000 entries).
const PROJECT_LIST_CALLS = 10;
// Objects read per folder to find its first three preview images.
const PROJECT_PREVIEW_SCAN = 50;
// Second, bounded preview page when the first held only tombstones/non-images.
const PROJECT_PREVIEW_RESCAN = 1000;
// Images returned for one gallery page (one R2 list call).
const MAX_PROJECT_ITEMS = 1000;
// Batches an old (non-batched) admin page's delete-project request walks: 25 x 200.
const DELETE_PROJECT_LEGACY_ROUNDS = 25;
// Batches an old page's rename-prefix request walks: 25 x 100.
const RENAME_PREFIX_LEGACY_ROUNDS = 25;

function mergeRenameBatches(a, b) {
  const out = { ...b };
  for (const k of ["moved", "missing", "skipped", "collisions", "failed"]) out[k] = (a[k] || 0) + (b[k] || 0);
  if (a.folderFull || b.folderFull) out.folderFull = true;
  out.collisionKeys = [...(a.collisionKeys || []), ...(b.collisionKeys || [])].slice(0, 20);
  out.failedKeys = [...(a.failedKeys || []), ...(b.failedKeys || [])].slice(0, 20);
  out.ok = a.ok && b.ok;
  return out;
}
// Admin list-images page size (cursor-paginated).
const LIST_IMAGES_PAGE = 500;
// Admin delete-project and rename-prefix batch sizes: see gallery-mutations.js.
const PUBLIC_REVIEW_PHOTO_BASE = "https://kilcon.work/api/reviews/photo";
// Public R2 custom domain; the images.kilcon.work/Reviews/* route lands here.
const PUBLIC_IMAGE_HOST = "images.kilcon.work";

function slugifyName(name) {
  return (name || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || "project";
}

const CATEGORY_PREFIX = {
  projects: "Projects/",
  furniture: "Furniture/",
  "new-construction": "New Construction/",
  remodels: "Remodels/",
  apparel: "Apparel/",
};

const PUBLIC_LIST_KEYS = [
  "projects",
  "furniture",
  "new-construction",
  "remodels",
  "apparel",
];


// --- helpers for admin security + keys ---------------------------------

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  const parts = header.split(";");
  for (const part of parts) {
    const [name, ...rest] = part.split("=");
    if (!name) continue;
    const key = decodeURIComponent(name.trim());
    const value = decodeURIComponent(rest.join("=").trim() || "");
    if (!key) continue;
    out[key] = value;
  }
  return out;
}

async function requireAdmin(request, env) {
  const secret = env.ADMIN_SECRET;
  const sessionVersion = env.SESSION_VERSION ?? "1";

  if (!secret || !sessionVersion) {
    console.error("[gallery-api] Missing ADMIN_SECRET or SESSION_VERSION in env");
    return json({ error: "Something went wrong. Please try again later." }, 500, request);
  }

  const cookieHeader = request.headers.get("Cookie") || "";
  const cookies = parseCookies(cookieHeader);
  const token = cookies["admin_auth"] || "";

  try {
    const ok = await verifyAdminToken(token, secret, sessionVersion);
    if (!ok) {
      return json({ error: "Unauthorized" }, 401, request);
    }
    return null;
  } catch (err) {
    console.error("[gallery-api] admin token verify error:", err);
    return json({ error: "Unauthorized" }, 401, request);
  }
}



// --- main worker --------------------------------------------------------
export default {
  async fetch(request, env, ctx) {
    if (env?.ALLOW_DEV_ORIGINS === "true") DEV_ORIGIN_REQUESTS.add(request);
    try {
      const url = new URL(request.url);
      const pathname = url.pathname;
      const params = url.searchParams;

      // images.kilcon.work routes: /Facebook/* is served through the D1
      // visibility gate (facebook-image.js). Review attachments are never served
      // from the public bucket; approved photos go through /api/reviews/photo.
      if (url.hostname === PUBLIC_IMAGE_HOST) {
        if (pathname.startsWith("/Facebook/")) return await serveFacebookImage(request, env, ctx);
        return new Response("Not found", { status: 404, headers: SECURITY_HEADERS });
      }

      // --- Handle OPTIONS (CORS preflight) ---
      if (request.method === "OPTIONS") {
        const origin = request.headers.get("Origin") || "";
        const allow = allowedOrigins(request).includes(origin)
          ? origin
          : "https://kilcon.work";

        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": allow,
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
            "Access-Control-Allow-Credentials": "true",
            "Access-Control-Max-Age": "86400",
            ...SECURITY_HEADERS,
          },
        });
      }

      // ---------- REVIEWS ROUTES ---------------------------------------

      if (pathname === "/api/reviews/summary" && request.method === "GET") {
        const ip = request.headers.get("CF-Connecting-IP") || "unknown";
        if (!await checkRateLimit(env.READ_LIMITER, `reviews-summary:${ip}`)) {
            return json({ error: "Too many requests" }, 429, request);
        }
        return await handleReviewsSummary(request, env);
      }

      if (pathname === "/api/reviews" && request.method === "GET") {
        const ip = request.headers.get("CF-Connecting-IP") || "unknown";
        if (!await checkRateLimit(env.READ_LIMITER, `reviews-list:${ip}`)) {
            return json({ error: "Too many requests" }, 429, request);
        }
        return await handleReviewsPublicList(request, env);
      }

      if (pathname === "/api/reviews/photo" && request.method === "GET") {
        const ip = request.headers.get("CF-Connecting-IP") || "unknown";
        if (!await checkRateLimit(env.READ_LIMITER, `review-photo:${ip}`)) {
            return json({ error: "Too many requests" }, 429, request);
        }
        return await handleReviewPhoto(request, env, url);
      }

      if (pathname === "/api/reviews/admin/migrate" && request.method === "POST") {
        const authResp = await requireAdmin(request, env);
        if (authResp) return authResp;
        const { status, body } = await runReviewMigration(request, env);
        return json(body, status, request);
      }

      if (pathname === "/api/reviews/submit" && request.method === "POST") {
        const ip = request.headers.get("CF-Connecting-IP") || "unknown";
        if (!await checkRateLimit(env.WRITE_LIMITER, `review-submit:${ip}`)) {
            return json({ error: "Too many submissions" }, 429, request);
        }
        return await handleReviewsSubmit(request, env);
      }

      // Admin reviews
      if (pathname === "/api/reviews/admin/list" && request.method === "GET") {
        return await handleReviewsAdminList(request, env);
      }

      if (pathname === "/api/reviews/admin/status" && request.method === "POST") {
        return await handleReviewsAdminStatus(request, env);
      }

      if (pathname === "/api/reviews/admin/reply" && request.method === "POST") {
        return await handleReviewsAdminReply(request, env);
      }

      if (pathname === "/api/reviews/admin/delete" && request.method === "POST") {
        return await handleReviewsAdminDelete(request, env);
      }

      // ---------- FACEBOOK PAGE WEBHOOK (public, signature-verified) ----

      if (pathname.startsWith("/api/gallery-api/facebook/") && !fbEnabled(env)) {
        return json({ error: "Not found" }, 404, request);
      }

      if (pathname === "/api/gallery-api/facebook/webhook") {
        return await handleFacebookWebhook(request, env, ctx);
      }

      if (pathname === "/api/gallery-api/facebook/backfill" && request.method === "POST") {
        const authResp = await requireAdmin(request, env);
        if (authResp) return authResp;
        const { status, body } = await runFacebookBackfill(request, env);
        return json(body, status, request);
      }

      if (pathname.startsWith("/api/gallery-api/facebook/admin/")) {
        const authResp = await requireAdmin(request, env);
        if (authResp) return authResp;
        const sub = pathname.slice("/api/gallery-api/facebook/admin/".length);
        const result = await handleFacebookAdmin(request, env, sub, galleryUrls(env));
        if (result.response) return result.response;
        return json(result.body, result.status, request);
      }

       // ---------- ADMIN ROUTES (all require admin_auth cookie) ----------

      if (pathname === "/api/gallery-api/upload" && request.method === "POST") {
        return await handleUpload(request, env);
      }

      if (pathname === "/api/gallery-api/list-images" && request.method === "GET") {
        return await listImages(env, request, url);
      }

      if (pathname === "/api/gallery-api/delete" && request.method === "POST") {
        return await deleteFile(env, request);
      }

      if (pathname === "/api/gallery-api/delete-project" && request.method === "POST") {
        return await deleteProject(env, request);
      }

      if (pathname === "/api/gallery-api/rename" && request.method === "POST") {
        return await renameObject(env, request);
      }

      if (pathname === "/api/gallery-api/rename-prefix" && request.method === "POST") {
        return handleRenamePrefix(request, env);
      }

      // ---------- PUBLIC READ ROUTES ------------------------------------

      if (pathname === "/api/gallery-api" && params.has("project")) {
        // Public read — NO rate limiting
        if (request.method !== "GET") {
          return json({ error: "Method not allowed" }, 405, request);
        }
        return await getProject(params.get("project"), env, request);
      }

      if (pathname === "/api/gallery-api") {
        if (request.method !== "GET") {
          return json({ error: "Method not allowed" }, 405, request);
        }
        // Normalize list param
        const rawList = params.get("list");
        const listParam = rawList ? rawList.toString().trim() : null;
      
        // Normalize & clamp all flag
        const allParam = params.get("all");
        const listAll = allParam === "1";

        // ADMIN-ONLY: ?all=1 enumerates all roots — require admin cookie
        if (listAll) {
          const authResp = await requireAdmin(request, env);
          if (authResp) return authResp;
        }
      
        // Validate listParam if present
        if (
          listParam &&
          !PUBLIC_LIST_KEYS.includes(listParam) &&
          listParam !== "highlights"
        ) {
          return json({ error: "Invalid list parameter" }, 400, request);
        }
      
        // Dedicated highlights handler
        if (listParam === "highlights") {
          return await listHighlights(env, request);
        }
      
        const onlyPrefix =
          listParam && CATEGORY_PREFIX[listParam]
            ? CATEGORY_PREFIX[listParam]
            : null;
      
        // Public pages: ?list=projects / ?list=furniture / ?list=new-construction / ?list=remodels / ?list=apparel
        // Admin manage page: ?all=1 (no list) → see EVERYTHING
        return await listProjects(env, request, { listAll, onlyPrefix, listParam, after: params.get("after") });
      }

      // IMPORTANT: 404 with CORS
      return json({ error: "Not found" }, 404, request);
    } catch (err) {
      console.error("Gallery worker error:", err);
      return json({ error: "Internal error" }, 500, request);
    }
  },

  async scheduled(controller, env, ctx) {
    // Kill switch off: no Facebook traffic at all, but already-due retention
    // deletes (D1 + R2 only) still run so removed content doesn't linger.
    if (!fbEnabled(env)) {
      ctx.waitUntil(runRetention(env));
      return;
    }
    ctx.waitUntil(
      handleFacebookScheduled(env).catch((err) =>
        console.error("[facebook] scheduled error:", err?.message || err)
      )
    );
  },
};
 
// ---------- LIST PROJECTS ----------
// Resume token ("after") for paged project lists. Three forms, all inside one
// of the roots this list may show:
//   "Root/"       start that root from the beginning
//   "Root/Sub/"   continue after that folder (and everything under it)
//   "Root/<key>"  continue after that object key (a root with many loose files)
function parseListAfter(after, roots) {
  if (typeof after !== "string" || after.length < 2 || after.length > 1024) return null;
  if (/[\u0000-\u001f\u007f]/.test(after)) return null;
  const root = roots.find((r) => after.startsWith(r));
  return root ? { root, fresh: after === root } : null;
}

// R2 startAfter is exclusive and compares keys in byte order. To skip a whole
// folder "A/B/", start after "A/B0": "/" (0x2F) sorts just below "0" (0x30), so
// every key under "A/B/" is passed while "A/B0…", "A/BC…" etc. are kept.
function startAfterFor(token) {
  return token.endsWith("/") ? token.slice(0, -1) + "0" : token;
}

async function listProjects(env, request, { listAll = false, onlyPrefix = null, listParam = null, after = null } = {}) {
  try {
    const projects = [];
    const root = await env.GALLERY_BUCKET.list({ prefix: "", delimiter: "/" });

    let level1 = (root.delimitedPrefixes || []).filter((p) => {
      const rootName = p.replace(/\/$/, "");
      return ALLOWED_ROOTS.includes(rootName);
    });

    if (!listAll) {
      if (onlyPrefix) {
        // Public: restrict to a single top-level directory
        level1 = level1.filter((p) => p === onlyPrefix);
      } else {
        // Backwards-compatible default: only “Projects/”
        level1 = level1.filter((p) => p === "Projects/");
      }
    }

    let resume = null;
    if (after !== null) {
      resume = parseListAfter(after, level1);
      if (!resume) return json({ error: "Invalid after" }, 400, request);
    }

    // Per-request budget: at most MAX_LIST_PROJECT_FOLDERS folders (one bounded
    // preview list each) and PROJECT_LIST_CALLS folder-listing calls. Anything
    // left is returned as `next`; the caller passes it back as ?after=.
    let next = null;
    let folders = 0;
    let calls = 0;

    roots: for (const prefix1 of level1) {
      if (resume && prefix1 < resume.root) continue;
      const resuming = !!resume && prefix1 === resume.root && !resume.fresh;
      if (folders >= MAX_LIST_PROJECT_FOLDERS) { next = prefix1; break; }

      let cursor;
      let token = resuming ? after : null; // last position fully handled
      let sawFolder = false;
      let finished = false;

      for (;;) {
        if (calls >= PROJECT_LIST_CALLS) {
          next = token || prefix1;
          break roots;
        }
        calls++;
        const page = await env.GALLERY_BUCKET.list(
          cursor ? { prefix: prefix1, delimiter: "/", cursor }
            : { prefix: prefix1, delimiter: "/", ...(token ? { startAfter: startAfterFor(token) } : {}) }
        );

        for (const prefix2 of page.delimitedPrefixes || []) {
          sawFolder = true;
          if (folders >= MAX_LIST_PROJECT_FOLDERS) {
            next = token || prefix1;
            break roots;
          }
          const project = await buildProjectFromPrefix(env, prefix2);
          folders++;
          token = prefix2;
          if (project) projects.push(project);
        }
        // The whole page is handled: move the position past loose files too.
        const lastKey = page.objects?.length ? page.objects[page.objects.length - 1].key : null;
        if (lastKey && (!token || lastKey > startAfterFor(token))) token = lastKey;

        if (!page.truncated) { finished = true; break; }
        cursor = page.cursor;
      }

      // A root without subfolders is itself one gallery (only decidable when
      // the root was listed from its start in this request).
      if (finished && !resuming && !sawFolder) {
        const project = await buildProjectFromPrefix(env, prefix1);
        folders++;
        if (project) projects.push(project);
      }
    }

    if (next) console.warn("[listProjects] page budget reached; more via next", next.split("/")[0]);

    // Facebook-imported projects join the public category lists (not the
    // admin ?all=1 view, which manages R2 folders only), on the last page.
    if (!next && !listAll && fbEnabled(env)) {
      const category = listParam || "projects";
      projects.push(...(await listFacebookProjects(env, category, galleryUrls(env))));
    }

    const payloadKey =
      listAll || !listParam || listParam === "projects"
      ? "projects"
      : listParam;

    const payload = { [payloadKey]: projects };
    // More folders remain: `next` is the ?after= value for the following page.
    if (next) Object.assign(payload, { truncated: true, next });
    return json(payload, 200, request);
  } catch (err) {
    console.error("listProjects error:", err);
    return json({ projects: [], error: "Failed to list projects" }, 500, request);
  }
}

async function listHighlights(env, request) {
  try {
    const bucket = env.GALLERY_BUCKET;
    if (!bucket) {
      console.error("[listHighlights] Missing GALLERY_BUCKET binding");
      return json({ items: [], error: "Something went wrong. Please try again later." }, 500, request);
    }

    // Grab everything under Highlights/
    const list = await bucket.list({ prefix: "Highlights/" });

    const items = [];

    for (const obj of list.objects) {
      if (!isLiveObject(obj) || !IMAGE_EXT.test(obj.key)) continue;
      if (obj.key.split("/").filter(Boolean).length !== 2) continue;

      const full = publicUrl(obj.key, env);
      const name = obj.key.split("/").pop() || "";

      items.push({
        name,
        full,
        thumb: buildThumbUrl(full, env),
      });
    }

    // Optional: stable order
    items.sort((a, b) => a.name.localeCompare(b.name));

    // Facebook photos tagged #highlight (or chosen on /admin/manage), newest first.
    if (fbEnabled(env)) items.push(...(await listFacebookHighlights(env, galleryUrls(env))));

    if (list.truncated) {
      console.error("[listHighlights] Highlights/ exceeds one list page; photos omitted");
      return json({ items, truncated: true }, 200, request);
    }
    return json({ items }, 200, request);
  } catch (err) {
    console.error("[listHighlights] error:", err);
    return json({ items: [], error: "Something went wrong. Please try again later." }, 500, request);
  }
}

async function buildProjectFromPrefix(env, prefix) {
  // Only three previews are needed; don't read the whole folder.
  let list = await env.GALLERY_BUCKET.list({ prefix, limit: PROJECT_PREVIEW_SCAN });

  const previews = [];
  const collect = (objects) => {
    for (const obj of objects) {
      if (!isLiveObject(obj) || !IMAGE_EXT.test(obj.key)) continue;
      previews.push(publicUrl(obj.key, env));
      if (previews.length >= 3) break;
    }
  };
  collect(list.objects);

  // Removed photos stay listed as tombstones; if the first page held no live
  // image, look once more (one bounded page) before treating the folder as empty.
  if (!previews.length && list.truncated && list.objects.length) {
    list = await env.GALLERY_BUCKET.list({ prefix, limit: PROJECT_PREVIEW_RESCAN, startAfter: list.objects[list.objects.length - 1].key });
    collect(list.objects);
  }

  if (!previews.length) return null;

  // prefix like "Projects/Ganz Re-Deck/" -> "Ganz Re-Deck"
  const trimmed = prefix.replace(/\/$/, "");
  const parts = trimmed.split("/");
  const folderName = parts[parts.length - 1].replace(/[_]+/g, " ");
  const slug = slugifyName(folderName);

  return {
    slug,
    prefix,
    name: folderName,
    year: "",
    location: "",
    summary: "",
    previews: previews.map((u) => ({ full: u, thumb: buildThumbUrl(u, env), })),
    images: { thumb: buildThumbUrl(previews[0], env), full: previews[0] },
  };
}

async function findPrefixByCategoryAndSlug(env, categoryKey, slug) {
  const wanted = String(slug || "").toLowerCase();

  // Map the category (e.g. "furniture") to an actual R2 prefix (e.g. "Furniture/")
  // Only known public categories; never fall back to an arbitrary R2 root.
  const categoryName = String(categoryKey || "").toLowerCase();
  if (!Object.hasOwn(CATEGORY_PREFIX, categoryName)) return null;
  let topPrefix = CATEGORY_PREFIX[categoryName];

  if (!topPrefix.endsWith("/")) {
    topPrefix = topPrefix + "/";
  }

  // List subfolders under that top-level prefix
  const level1List = await env.GALLERY_BUCKET.list({
    prefix: topPrefix,
    delimiter: "/",
  });

  const level2 = level1List.delimitedPrefixes || [];

  // Case 1: category has subfolders: Furniture/Cabinets/, Furniture/Epoxy/, etc.
  if (level2.length) {
    for (const prefix2 of level2) {
      const trimmed = prefix2.replace(/\/$/, "");
      const name = trimmed.split("/").pop() || "";
      if (slugifyName(name) === wanted) {
        return prefix2;
      }
    }
  } else {
    // Case 2: no subfolders, images directly in the category folder
    const trimmed = topPrefix.replace(/\/$/, "");
    const name = trimmed.split("/").pop() || "";
    if (slugifyName(name) === wanted) {
      return topPrefix;
    }
  }

  return null;
}

async function findPrefixBySlug(env, slug) {
  const wanted = String(slug || "").toLowerCase();

  // Top level
  const root = await env.GALLERY_BUCKET.list({ prefix: "", delimiter: "/" });
  // Only public gallery roots: Reviews/, Facebook/ and any other storage
  // prefixes must never be addressable through ?project=<slug>.
  let level1 = (root.delimitedPrefixes || []).filter((p) =>
    ALLOWED_ROOTS.includes(p.replace(/\/$/, ""))
  );

  for (const prefix1 of level1) {
    const list1 = await env.GALLERY_BUCKET.list({
      prefix: prefix1,
      delimiter: "/",
    });
    const level2 = list1.delimitedPrefixes || [];

    if (level2.length) {
      for (const prefix2 of level2) {
        const trimmed = prefix2.replace(/\/$/, "");
        const name = trimmed.split("/").pop() || "";
        if (slugifyName(name) === wanted) return prefix2;
      }
    } else {
      const trimmed = prefix1.replace(/\/$/, "");
      const name = trimmed.split("/").pop() || "";
      if (slugifyName(name) === wanted) return prefix1;
    }
  }

  return null;
}

// ---------- SINGLE PROJECT ----------
async function getProject(projectKey, env, request) {
  try {
    if (typeof projectKey !== "string" || projectKey.length > 256) {
      return json({ project: null, items: [] }, 400, request);
    }

    const normalizedKey = projectKey.trim().toLowerCase();

    // Allow only slugs and category/slug: letters, numbers, dashes, slashes
    if (!/^[a-z0-9\-\/]+$/.test(normalizedKey)) {
      return json({ project: null, items: [] }, 400, request);
    }

    let prefix = null;

    // support "category/slug" syntax, e.g. "furniture/decks"
    if (normalizedKey.includes("/")) {
      const [categoryPart, slugPartRaw] = normalizedKey.split("/", 2);
      const slugPart = slugPartRaw || "";

      // Try to find within a specific category
      prefix = await findPrefixByCategoryAndSlug(env, categoryPart, slugPart);
    }

    // Backwards-compatible fallback: plain slug (old behavior)
    if (!prefix) {
      prefix = await findPrefixBySlug(env, normalizedKey);
    }

    // Defense in depth: whatever resolved the prefix, it must be a public root.
    if (prefix && !ALLOWED_ROOTS.includes(prefix.split("/")[0])) prefix = null;

    if (!prefix) {
      const fb = fbEnabled(env) ? await getFacebookProject(env, normalizedKey, galleryUrls(env)) : null;
      if (fb) return json(fb, 200, request);
      return json({ project: null, items: [] }, 404, request);
    }

    const list = await env.GALLERY_BUCKET.list({ prefix, limit: MAX_PROJECT_ITEMS });

    const items = [];

    for (const obj of list.objects) {
      if (!isLiveObject(obj) || !IMAGE_EXT.test(obj.key)) continue;

      const full = publicUrl(obj.key, env);
      const thumb = buildThumbUrl(full, env);
      const fileName = obj.key.split("/").pop();

      items.push({
        name: fileName,
        full,
        thumb,
      });
    }

    // Facebook photos merged into this gallery (caption match or admin move)
    const linked = fbEnabled(env) ? await getLinkedFacebookGallery(env, prefix, galleryUrls(env)) : null;
    if (linked) items.push(...linked.items);

    // A folder whose objects are all tombstones was deleted or renamed away.
    if (!items.length && list.objects.length && !list.objects.some(isLiveObject)) {
      return json({ project: null, items: [] }, 404, request);
    }

    items.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));

    // Drop just the top-level folder (Projects/Furniture/New Construction/Remodels/etc.)
    const projectFolder = prefix
      .split("/")
      .filter(Boolean)
      .slice(1) // remove top-level category
      .join(" ")
      .replace(/[_]+/g, " ");

    const project = {
      name: projectFolder,
      description: linked?.description || "",
    };

    // Folder capacity (gallery-mutations.js) keeps admin folders inside one
    // page; a truncated page means writes outside the Worker. Never silent.
    if (list.truncated) {
      console.error("[getProject] folder exceeds one list page; photos omitted", prefix);
      return json({ project, items, truncated: true }, 200, request);
    }
    return json({ project, items }, 200, request);
  } catch (err) {
    console.error("getProject error:", err, "projectKey=", projectKey);
    return json(
      { project: null, items: [], error: "Failed to load project" },
      500,
      request
    );
  }
}

const THUMB_PARAMS = "width=480,fit=cover,quality=80";

function buildThumbUrl(full, env) {
  // If you haven't wired a thumbnail base, just fall back to full
  const baseForResize = env.THUMB_BASE_URL || null;
  if (!baseForResize) return full;

  try {
    const u = new URL(full);
    const path = u.pathname.replace(/^\/+/, "");
    const base = baseForResize.replace(/\/+$/, "");
    // Facebook photos use the gated Worker thumbnail, never /cdn-cgi/image
    // (which would bypass the visibility check). Manual gallery images unchanged.
    return facebookThumbUrl(base, path) ?? `${base}/cdn-cgi/image/${THUMB_PARAMS}/${path}`;
  } catch (e) {
    console.warn("buildThumbUrl failed for", full, e);
    return full;
  }
}

// ---------- ADMIN IMPLEMENTATIONS --------------------------------------

// Create-only refusals from storeObject (gallery-mutations.js).
const UPLOAD_REFUSALS = new Set(["exists", "retired", "folder-full"]);

// POST /api/gallery-api/upload  (multipart/form-data)
async function handleUpload(request, env) {
  const authResp = await requireAdmin(request, env);
  if (authResp) return authResp;

  // Every admin gallery write goes through the lock; without it, refuse.
  const lock = galleryLock(env);
  if (!lock) {
    console.error("[upload] Missing GALLERY_LOCK binding");
    return json({ error: "Something went wrong. Please try again later." }, 500, request);
  }

  const parsed = await readBoundedFormData(request, MAX_GALLERY_UPLOAD_REQUEST_BYTES);
  if (!parsed.form) {
    return json({ error: parsed.error, maxRequestBytes: MAX_GALLERY_UPLOAD_REQUEST_BYTES }, parsed.status, request);
  }

  // Validate everything first, then store only the files that passed.
  const accepted = [];
  const rejected = [];
  let fileCount = 0;

  for (const [fieldName, value] of parsed.form.entries()) {
    if (fieldName === "notes") continue;
    if (!(value instanceof File)) continue;

    if (++fileCount > MAX_GALLERY_UPLOAD_FILES) {
      rejected.push({ name: String(fieldName).slice(0, 200), reason: "too-many-files" });
      continue;
    }

    const key = sanitizeKey(fieldName);
    if (!key || !isSafeUploadKey(key)) {
      console.warn("[upload] rejected key", String(fieldName).slice(0, 200));
      rejected.push({ name: String(fieldName).slice(0, 200), reason: "invalid-path" });
      continue;
    }

    const check = await validateImageFile(value, { name: key, maxBytes: MAX_GALLERY_UPLOAD_FILE_BYTES });
    if (!check.ok) {
      console.warn("[upload] rejected file", key, check.reason);
      rejected.push({ name: key, reason: check.reason });
      continue;
    }
    accepted.push({ key, file: value, contentType: check.contentType });
  }

  const urls = [];
  for (const { key, file, contentType } of accepted) {
    // Streamed to the lock (no extra in-memory copy); the type is the one we
    // sniffed, never the client's.
    let outcome;
    try {
      outcome = await lock.upload(key, file.stream(), file.size, contentType);
    } catch (err) {
      console.error("[upload] store failed", key, err?.message || err);
      rejected.push({ name: key, reason: "store-failed" });
      continue;
    }
    if (outcome !== "stored") {
      // Uploads only create new names (gallery-mutations.js): an existing or
      // retired name, or a full folder, is refused and nothing is overwritten.
      console.warn("[upload] create-only write refused", key, outcome);
      rejected.push({ name: key, reason: UPLOAD_REFUSALS.has(outcome) ? outcome : "exists" });
      continue;
    }
    urls.push(publicUrl(key, env));
  }

  const body = {
    ok: rejected.length === 0,
    uploaded: urls.length,
    urls,
    rejected,
    limits: { maxFileBytes: MAX_GALLERY_UPLOAD_FILE_BYTES, maxRequestBytes: MAX_GALLERY_UPLOAD_REQUEST_BYTES },
  };
  if (!urls.length && rejected.some((r) => r.reason === "store-failed")) {
    return json({ ...body, error: "Upload failed. Please try again." }, 500, request);
  }
  if (!urls.length && rejected.some((r) => UPLOAD_REFUSALS.has(r.reason))) {
    return json({ ...body, error: "A photo with that name already exists, was deleted, or the folder is full. Nothing was overwritten." }, 409, request);
  }
  if (!urls.length && rejected.length) {
    return json({ ...body, error: "No valid images were uploaded." }, 400, request);
  }
  return json(body, 200, request);
}

// GET /api/gallery-api/list-images?prefix=Projects/Foo/
async function listImages(env, request, url) {
  const authResp = await requireAdmin(request, env);
  if (authResp) return authResp;

  const rawPrefix = url.searchParams.get("prefix");
  let prefix = sanitizePrefix(rawPrefix);
  if (!prefix) {
    return json({ objects: [], error: "Invalid prefix" }, 400, request);
  }
  // normalize to folder prefix
  if (!prefix.endsWith("/")) prefix += "/";
  
  const bucket = env.GALLERY_BUCKET;
  if (!bucket) {
    console.error("[list-images] Missing GALLERY_BUCKET binding");
    return json({ objects: [], error: "Something went wrong. Please try again later." }, 500, request);
  }

  // Opaque R2 cursor from a previous page; reject anything that isn't one.
  const rawCursor = url.searchParams.get("cursor");
  if (rawCursor !== null && !R2_CURSOR_RE.test(rawCursor)) {
    return json({ objects: [], error: "Invalid cursor" }, 400, request);
  }

  try {
    const list = await bucket.list({ prefix, limit: LIST_IMAGES_PAGE, cursor: rawCursor || undefined });

    const objects = (list.objects || [])
      .filter((obj) => isLiveObject(obj) && IMAGE_EXT.test(obj.key))
      .map((obj) => ({
        key: obj.key,
        name: obj.key.split("/").pop() || "",
        size: obj.size ?? null,
        uploaded: obj.uploaded
          ? new Date(obj.uploaded).toISOString()
          : null,
      }));

    const body = { objects };
    if (list.truncated && list.cursor) body.cursor = list.cursor;
    return json(body, 200, request);
  } catch (err) {
    console.error("[list-images] error for prefix", prefix, err);
    return json(
      { objects: [], error: "Failed to list images" },
      500,
      request,
    );
  }
}

// POST /api/gallery-api/delete  { "key": "Projects/Foo/img.jpg" }
async function deleteFile(env, request) {
  const authResp = await requireAdmin(request, env);
  if (authResp) return authResp;

  const lock = galleryLock(env);
  if (!lock) {
    console.error("[delete] Missing GALLERY_LOCK binding");
    return json({ error: "Something went wrong. Please try again later." }, 500, request);
  }

  const body = await request.json().catch(() => ({}));
  const rawKey = typeof body.key === "string" ? body.key : null;
  const key = sanitizeKey(rawKey);

  if (!key) {
    return json({ error: "Invalid key" }, 400, request);
  }

  try {
    const outcome = await lock.remove(key);
    if (outcome === "changed") {
      return json({ ok: false, error: "The file changed before it could be deleted; reload and try again" }, 409, request);
    }
    return json({ ok: true }, 200, request);
  } catch (err) {
    console.error("[delete] Failed:", err);
    return json({ error: "Delete failed." }, 500, request);
  }
}

// POST /api/gallery-api/delete-project  { "prefix": "Projects/Foo/" }
async function deleteProject(env, request) {
  const authResp = await requireAdmin(request, env);
  if (authResp) return authResp;

  const lock = galleryLock(env);
  if (!lock) {
    console.error("[delete-project] Missing GALLERY_LOCK binding");
    return json({ error: "Something went wrong. Please try again later." }, 500, request);
  }

  const body = await request.json().catch(() => ({}));
  const rawPrefix = typeof body.prefix === "string" ? body.prefix : null;
  let prefix = sanitizePrefix(rawPrefix);
  // The current admin page sends batched: true and repeats while done === false.
  const batched = body.batched === true;

  if (!prefix) {return json({ error: "Invalid prefix" }, 400, request); }

  if (!prefix.endsWith("/")) prefix += "/";

  // Resume point (the previous batch's `next`). Removed objects stay listed as
  // tombstones, so batches advance by position. Repeating a batch is safe: a
  // tombstone is skipped and an object that changed since the listing is kept.
  let startAfter;
  if (body.startAfter !== undefined) {
    startAfter = body.startAfter;
    if (typeof startAfter !== "string" || startAfter.length > 1024 || !startAfter.startsWith(prefix) ||
        /[\u0000-\u001f\u007f]/.test(startAfter)) {
      return json({ error: "Invalid startAfter" }, 400, request);
    }
  }

  // One bounded batch per request (batched client). An older admin page sends
  // one request without a cursor, so for it the Worker walks the batches
  // itself, up to DELETE_PROJECT_LEGACY_ROUNDS.
  const rounds = batched ? 1 : DELETE_PROJECT_LEGACY_ROUNDS;
  let deleted = 0;
  let changed = 0;
  const changedKeys = [];
  let cursor = startAfter;
  let truncated = false;
  try {
    for (let i = 0; i < rounds; i++) {
      const batch = await lock.deleteBatch(prefix, cursor);
      deleted += batch.deleted;
      changed += batch.changed;
      changedKeys.push(...(batch.changedKeys || []));
      truncated = batch.truncated;
      cursor = batch.next;
      if (!truncated) break;
    }
  } catch (err) {
    // Report what this request has not finished; repeating it is safe.
    console.error("[delete-project] failed:", err?.message || err);
    return json({ ok: false, deleted, done: false, error: "Delete failed" }, 500, request);
  }

  const result = { ok: changed === 0, deleted, changed, done: !truncated };
  if (changed) result.changedKeys = changedKeys.slice(0, 20);
  if (truncated) result.next = cursor;
  // An older admin page treats 2xx as finished: tell it the truth with a
  // non-2xx status when files remain or some changed meanwhile.
  if (!batched && (truncated || changed)) {
    return json({ ...result, ok: false, error: truncated ? "Folder has more files; repeat the delete" : "Some files changed and were kept" }, 409, request);
  }
  return json(result, 200, request);
}

// POST /api/gallery-api/rename  { "oldKey": "...", "newKey": "..." }
async function renameObject(env, request) {
  const authResp = await requireAdmin(request, env);
  if (authResp) return authResp;

  const lock = galleryLock(env);
  if (!lock) {
    console.error("[rename] Missing GALLERY_LOCK binding");
    return json({ error: "Something went wrong. Please try again later." }, 500, request);
  }

  const body = await request.json().catch(() => ({}));
  const oldKey = sanitizeKey(typeof body.oldKey === "string" ? body.oldKey : null);
  const newKey = sanitizeKey(typeof body.newKey === "string" ? body.newKey : null);

  if (!oldKey || !newKey) {
    return json({ error: "Invalid key" }, 400, request);
  }
  // Renaming onto itself used to copy and then delete the only copy.
  if (oldKey === newKey) {
    return json({ error: "New name is the same as the old name" }, 400, request);
  }

  try {
    const outcome = await lock.move(oldKey, newKey);
    if (outcome === "missing") return json({ error: "Source not found" }, 404, request);
    if (outcome === "collision") {
      return json({ ok: false, error: "A file with that name already exists" }, 409, request);
    }
    if (outcome === "retired") {
      return json({ ok: false, error: "That name belonged to a deleted or renamed photo and can't be reused yet; choose another name" }, 409, request);
    }
    if (outcome === "folder-full") {
      return json({ ok: false, error: "The destination folder is full" }, 409, request);
    }
    if (outcome === "changed") {
      return json({ ok: false, error: "The file changed during the rename; try again" }, 409, request);
    }
    console.log("[rename] success", { oldKey, newKey, outcome });
    return json({ ok: true }, 200, request);
  } catch (err) {
    console.error("[rename] Failed:", err);
    return json({ error: "Rename failed." }, 500, request);
  }
}

async function handleRenamePrefix(request, env) {
  // Require admin cookie like other admin routes
  const authResp = await requireAdmin(request, env);
  if (authResp) return authResp;

  const lock = galleryLock(env);
  if (!lock) {
    console.error("[rename-prefix] Missing GALLERY_LOCK binding");
    return json({ error: "Something went wrong. Please try again later." }, 500, request);
  }

  const body = await request.json().catch(() => null);
  if (!body || !body.oldPrefix || !body.newPrefix) {
    return json({ error: "oldPrefix and newPrefix required" }, 400, request);
  }
  const batched = body.batched === true;

  // Sanitize and normalise both prefixes
  const oldRaw = String(body.oldPrefix || "");
  const newRaw = String(body.newPrefix || "");

  let oldPrefix = sanitizePrefix(oldRaw);
  let newPrefix = sanitizePrefix(newRaw);

  if (!oldPrefix || !newPrefix) {
    return json({ error: "Invalid prefix" }, 400, request);
  }

  if (!oldPrefix.endsWith("/")) oldPrefix += "/";
  if (!newPrefix.endsWith("/")) newPrefix += "/";

  const oldRoot = oldPrefix.split("/").filter(Boolean)[0] || "";
  const newRoot = newPrefix.split("/").filter(Boolean)[0] || "";
  if (!oldRoot || !newRoot || oldRoot !== newRoot) {
    return json({ error: "Root cannot be changed" }, 400, request);
  }
  // A folder moved into (or onto) itself would keep relisting its own copies.
  if (oldPrefix === newPrefix || newPrefix.startsWith(oldPrefix) || oldPrefix.startsWith(newPrefix)) {
    return json({ error: "Folders cannot be nested in themselves" }, 400, request);
  }

  // Resume point from the previous batch: the last key that batch listed.
  // Moved keys leave the old prefix; kept keys (non-images, collisions,
  // failures) stay, so the next batch starts after them. It is only a list
  // position (never read or written), so it just has to be a key-sized string
  // inside the old prefix.
  let startAfter;
  if (body.startAfter !== undefined) {
    startAfter = body.startAfter;
    if (typeof startAfter !== "string" || startAfter.length > 1024 || !startAfter.startsWith(oldPrefix) ||
        /[\u0000-\u001f\u007f]/.test(startAfter)) {
      return json({ error: "Invalid startAfter" }, 400, request);
    }
  }

  console.log("[rename-prefix] renaming", oldPrefix, "→", newPrefix);

  // Each move is a create-only copy plus a tombstone of the exact source
  // version copied (gallery-mutations.js), so overlapping writes cannot lose
  // a photo; the lock only orders them.
  // Moved objects leave tombstones that stay listed, so an older admin page
  // (one request, no cursor) could not progress by repeating; for it the
  // Worker walks the batches itself, up to RENAME_PREFIX_LEGACY_ROUNDS.
  const rounds = batched ? 1 : RENAME_PREFIX_LEGACY_ROUNDS;
  let result;
  try {
    let cursor = startAfter;
    for (let i = 0; i < rounds; i++) {
      const batch = await lock.renameBatch(oldPrefix, newPrefix, cursor);
      result = result ? mergeRenameBatches(result, batch) : batch;
      if (batch.done) break;
      cursor = batch.next;
    }
  } catch (err) {
    console.error("[rename-prefix] failed:", err?.message || err);
    return json({ ok: false, moved: result?.moved || 0, done: false, error: "Rename prefix failed." }, 500, request);
  }
  const done = result.done;

  if (result.folderFull) {
    return json({ ...result, ok: false, error: "The destination folder is full" }, 409, request);
  }

  // An older admin page sends one request and treats 2xx as complete: only a
  // finished, clean rename may answer 2xx there.
  if (!batched && (!done || !result.ok)) {
    return json({ ...result, ok: false, error: done ? "Some files were not moved" : "Folder has more files; repeat the rename" }, 409, request);
  }
  return json(result, 200, request);
}

// ---------- HELPERS ----------
function galleryUrls(env) {
  return {
    publicUrl: (key) => publicUrl(key, env),
    thumbUrl: (full) => buildThumbUrl(full, env),
  };
}

function publicUrl(key, env) {
  const base = env.BUCKET_BASE_URL; // e.g. "https://pub-xxxx.r2.dev"
  return `${base}/${encodeURIComponent(key).replace(/%2F/g, "/")}`;
}

// ================== REVIEWS IMPLEMENTATION =============================

async function listAllReviews(env) {
  return await listReviews(env);
}

function reviewsToPublic(rec, env) {
  return {
    id: rec.id,
    createdAt: rec.createdAt,
    rating: rec.rating,
    text: rec.text,
    clientNamePublic: rec.clientNamePublic,
    projectType: rec.projectType,
    location: rec.location || null,
    photoUrl: reviewPhotoUrl(rec, env),
    adminReply: rec.adminReply || null,
    adminReplyAt: rec.adminReplyAt || null,
    featured: !!rec.featured,
  };
}

// Explicit admin fields (no spread of the stored record; photoKey stays internal).
function reviewToAdmin(rec, env) {
  return {
    id: rec.id,
    createdAt: rec.createdAt,
    status: rec.status,
    featured: !!rec.featured,
    rating: rec.rating,
    text: rec.text,
    clientNameFull: rec.clientNameFull ?? null,
    clientNamePublic: rec.clientNamePublic,
    projectType: rec.projectType,
    location: rec.location || null,
    allowMarketing: !!rec.allowMarketing,
    photoUrl: reviewPhotoUrl(rec, env),
    adminReply: rec.adminReply || null,
    adminReplyAt: rec.adminReplyAt || null,
  };
}

function buildPublicName(full, showFull) {
  const trimmed = (full || "").trim();
  if (!trimmed) return "Client";
  if (showFull) return trimmed;

  const parts = trimmed.split(/\s+/);
  const first = parts[0] || "";
  const last = parts[1] || "";
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  if (last) return `${cap(first)} ${last.charAt(0).toUpperCase()}.`;
  return cap(first);
}

function clampRating(raw) {
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n);
  if (r < 1 || r > 5) return null;
  return r;
}

// Review photos are served only through /api/reviews/photo, which checks
// approval; the stored photoUrl (public bucket URL) is never handed out.
// Review photos are served only through /api/reviews/photo, which checks
// approval; the stored photoUrl (public bucket URL) is never handed out.
function reviewPhotoUrl(rec, env) {
  if (!reviewPhotoKey(rec, env)) return null;
  return `${PUBLIC_REVIEW_PHOTO_BASE}?id=${encodeURIComponent(rec.id)}`;
}



// GET /api/reviews/photo?id=r_...  approved reviews publicly, any review for admins
// GET /api/reviews/photo?id=r_...  approved reviews publicly, any review for admins
async function handleReviewPhoto(request, env, url) {
  const id = url.searchParams.get("id") || "";
  const notFound = () => json({ error: "Not found" }, 404, request);
  if (!REVIEW_ID_RE.test(id)) return notFound();

  const rec = await getReview(env, id);
  const key = rec ? reviewPhotoKey(rec, env) : null;
  if (!key) return notFound();

  // Cloudflare Image Transformations cache their output independently of this
  // Worker, so a resized copy could outlive a withdrawal. The site never
  // resizes review photos; refuse every transformation fetch.
  if (/image-resizing/i.test(request.headers.get("Via") || "")) return notFound();

  const approved = rec.status === "approved";
  if (!approved) {
    // Same 404 for non-admins so the response doesn't reveal a private review.
    const authResp = await requireAdmin(request, env);
    if (authResp) return notFound();
  }

  // Approved photos may be stored by the viewer's browser but must be
  // revalidated on every use, so hiding or deleting a review takes effect at
  // once. Revalidation re-runs the approval check above.
  const resp = await photoResponse(env, key, {
    revalidate: approved,
    ifNoneMatch: request.headers.get("If-None-Match"),
  });
  return resp || notFound();
}

// ---- public: summary ----
async function handleReviewsSummary(request, env) {
  try {
    const all = await listAllReviews(env);
    const approved = all.filter((r) => r.status === "approved");

    if (!approved.length) {
      return json({
        averageRating: 0,
        totalReviews: 0,
        ratingBreakdown: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 },
      }, 200, request);
    }

    const breakdown = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    let sum = 0;
    for (const r of approved) {
      sum += r.rating;
      breakdown[r.rating] = (breakdown[r.rating] || 0) + 1;
    }
    const avg = sum / approved.length;

    return json({
      averageRating: Math.round(avg * 10) / 10,
      totalReviews: approved.length,
      ratingBreakdown: breakdown,
    }, 200, request);
  } catch (e) {
    console.error("[reviews] summary error:", e);
    return json({ error: "Failed to load summary" }, 500, request);
  }
}

// ---- public: list ----
async function handleReviewsPublicList(request, env) {
  try {
    const url = new URL(request.url);

    // Sanitize projectType
    let projectType = url.searchParams.get("projectType");
    if (projectType) {
      projectType = projectType.toString().trim();
      // Hard cap length to avoid nonsense input
      if (projectType.length > 50) {
        projectType = null;
      }
    }

    // Safe pagination: clamp page and pageSize
    const rawPage = Number(url.searchParams.get("page") || "1");
    let page = Number.isFinite(rawPage) ? Math.floor(rawPage) : 1;
    if (page < 1) page = 1;
    if (page > 100) page = 100;
    
    const rawPageSize = Number(url.searchParams.get("pageSize") || "10");
    let pageSize = Number.isFinite(rawPageSize) ? Math.floor(rawPageSize) : 10;
    if (pageSize < 1) pageSize = 1;
    if (pageSize > 50) pageSize = 50; // prevent massive slices

    const all = await listAllReviews(env);
    let filtered = all.filter((r) => r.status === "approved");

    if (projectType) {
      filtered = filtered.filter((r) => r.projectType === projectType);
    }

    const hasTypeFilter = !!projectType;

    filtered.sort((a, b) => {
      // When not filtered by category, featured reviews float to top
      if (!hasTypeFilter) {
        const af = a.featured ? 1 : 0;
        const bf = b.featured ? 1 : 0;
        if (bf !== af) {
          return bf - af; // featured (1) before non-featured (0)
        }
      }

      // Tie-breaker (or when category filter is active): newest first
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });

    const start = (page - 1) * pageSize;
    const slice = filtered.slice(start, start + pageSize);

    return json({
      total: filtered.length,
      page,
      pageSize,
      reviews: slice.map((r) => reviewsToPublic(r, env)),
    }, 200, request);
  } catch (e) {
    console.error("[reviews] list error:", e);
    return json({ error: "Failed to list reviews" }, 500, request);
  }
}

// ---- public: submit ----
async function handleReviewsSubmit(request, env) {
  try {
    // Review records and photos are private; refuse rather than fall back
    // to the world-readable gallery bucket.
    if (!env.PRIVATE_BUCKET) {
      console.error("[reviews] Missing PRIVATE_BUCKET binding; refusing submission");
      const accept = request.headers.get("Accept") || "";
      if (accept.includes("text/html")) {
        return redirectReviews(request, "?err=server");
      }
      return json({ error: "Something went wrong. Please try again later." }, 500, request);
    }

    const ct = request.headers.get("content-type") || "";

    if (!ct.includes("multipart/form-data")) {
      // HTML form posts should be multipart; others get a JSON error
      const accept = request.headers.get("Accept") || "";

      if (accept.includes("text/html")) {
        return redirectReviews(request, "?err=input");
      }

      return json({ error: "Expected multipart/form-data" }, 400, request);
    }

    // Public endpoint: never buffer more than one maximum review.
    const parsed = await readBoundedFormData(request, MAX_REVIEW_REQUEST_BYTES);
    if (!parsed.form) {
      const accept = request.headers.get("Accept") || "";
      if (accept.includes("text/html")) {
        return redirectReviews(request, parsed.status === 413 ? "?err=photo" : "?err=input");
      }
      return json({ error: parsed.error }, parsed.status, request);
    }
    const form = parsed.form;

    const name = (form.get("name") || "").toString().trim();
    const projectType = ((form.get("projectType") || "other").toString().trim()) || "other";
    const location = (form.get("location") || "").toString().trim();
    const rating = clampRating((form.get("rating") || "").toString());
    const text = (form.get("text") || "").toString().trim();

    const showFullName = (form.get("showFullName") || "").toString() === "on";
    const allowMarketing = (form.get("allowMarketing") || "").toString() === "on";
    const cfToken = (form.get("cf-turnstile-response") || "").toString();

    if (name.length < 2 || !rating || text.length < 40) {
      const accept = request.headers.get("Accept") || "";
      if (accept.includes("text/html")) {
        return redirectReviews(request, "?err=input");
      }
      return json({ error: "Invalid input" }, 400, request);
    }

    // Optional Turnstile verify if bound
    if (env.TURNSTILE_SECRET) {
      try {
        const vr = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            secret: env.TURNSTILE_SECRET,
            response: cfToken,
            remoteip: request.headers.get("CF-Connecting-IP") || undefined,
          }),
        });
        const verify = await vr.json();
        if (!verify || !verify.success) {
          console.warn("[reviews] Turnstile failed:", verify);
          const accept = request.headers.get("Accept") || "";

          if (accept.includes("text/html")) {
            return redirectReviews(request, "?err=captcha");
          }
          return json({ error: "Captcha failed" }, 400, request);
        }
      } catch (e) {
        console.warn("[reviews] Turnstile error:", e);
        const accept = request.headers.get("Accept") || "";

        if (accept.includes("text/html")) {
          return redirectReviews(request, "?err=captcha");
        }
        return json({ error: "Captcha failed" }, 400, request);
      }
    }

    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const rand = Math.random().toString(36).slice(2, 8);
    const id = `r_${ts}_${rand}`;

    // optional photo
    let photoKey = null;
    const photo = form.get("photo");
    if (photo instanceof File && photo.size > 0) {
      const safeName =
        (photo.name || "photo.jpg").replace(/[^a-zA-Z0-9._-]+/g, "_") || "photo.jpg";
      
      // Allowed extension, size limit, and the bytes must really be that format.
      // The stored type is derived server-side; the client MIME type is never stored.
      const check = await validateImageFile(photo, { name: safeName, maxBytes: MAX_REVIEW_PHOTO_BYTES });

      if (!check.ok) {
        const accept = request.headers.get("Accept") || "";
        if (accept.includes("text/html")) {
          return redirectReviews(request, "?err=photo");
        }
        return json({ error: "Invalid photo type" }, 400, request);
      }

      photoKey = `${REVIEWS_PHOTO_PREFIX}${id}/${safeName}`;
      await savePhoto(env, photoKey, photo);
    }

    const rec = {
      id,
      createdAt: new Date().toISOString(),
      status: "pending",
      featured: false,
      rating,
      text,
      clientNameFull: name,
      clientNamePublic: buildPublicName(name, showFullName),
      projectType,
      location: location || null,
      photoKey,
      photoUrl: null,
      allowMarketing,
      adminReply: null,
      adminReplyAt: null,
    };

    await putReview(env, rec);

     // Decide response based on client
     const accept = request.headers.get("Accept") || "";

     // Browser form post → redirect back with ?sent=1
     if (accept.includes("text/html")) {
       return redirectReviews(request, "?sent=1");
     }
    
    // API clients → JSON
    return json({ ok: true }, 200, request);
  } catch (e) {
    console.error("[reviews] submit error:", e);
    const accept = request.headers.get("Accept") || "";
    if (accept.includes("text/html")) {
      // Generic server error for browsers
      return redirectReviews(request, "?err=server");
    }
    return json({ error: "Failed to submit review" }, 500, request);
  }
}

/**
 * Helper: redirect back to the reviews page with a given suffix
 * e.g. "?sent=1" or "?err=captcha"
 */
function redirectReviews(request, suffix) {
  const ref = request.headers.get("Referer");
  let origin = "https://kilcon.work";

  if (ref) {
    try {
      const u = new URL(ref);
      if (allowedOrigins(request).includes(u.origin)) origin = u.origin;
    } catch {
      // keep default origin
    }
  }

  const target = `${origin}/reviews${suffix || ""}#leave-review`;
  return Response.redirect(target, 303);
}

// ---- admin: list ----
async function handleReviewsAdminList(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth) return auth;

  try {
    const url = new URL(request.url);
    const statusFilter = url.searchParams.get("status");
    const projectType = url.searchParams.get("projectType");

    const { reviews: all, truncated, readErrors } = await listReviewsBounded(env);
    let filtered = all;
    if (statusFilter) {
      filtered = filtered.filter((r) => r.status === statusFilter);
    }
    if (projectType) {
      filtered = filtered.filter((r) => r.projectType === projectType);
    }

    filtered.sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    return json(
      {
        reviews: filtered.map((r) => reviewToAdmin(r, env)),
        ...(truncated ? { truncated: true } : {}),
        ...(readErrors ? { readErrors } : {}),
      },
      200,
      request
    );
  } catch (e) {
    console.error("[reviews] admin list error:", e);
    return json({ error: "Failed to load reviews" }, 500, request);
  }
}

// ---- admin: status / featured ----
async function handleReviewsAdminStatus(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth) return auth;

  try {
    const body = await request.json().catch(() => ({}));
    const id = String(body.id || "");
    const status = String(body.status || "");
    const featured = !!body.featured;

    if (!REVIEW_ID_RE.test(id) || !["pending", "approved", "hidden"].includes(status)) {
      return json({ error: "Invalid input" }, 400, request);
    }

    const rec = await getReview(env, id);
    if (!rec) return json({ error: "Not found" }, 404, request);

    rec.status = status;
    rec.featured = featured;

    // Saved to the private bucket; a legacy public copy is superseded.
    await putReview(env, rec);

    return json({ ok: true }, 200, request);
  } catch (e) {
    console.error("[reviews] admin status error:", e);
    return json({ error: "Failed to update status" }, 500, request);
  }
}

// ---- admin: reply ----
async function handleReviewsAdminReply(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth) return auth;

  try {
    const body = await request.json().catch(() => ({}));
    const id = String(body.id || "");
    const replyText = String(body.replyText || "").trim();

    if (!REVIEW_ID_RE.test(id)) return json({ error: "Invalid input" }, 400, request);

    const rec = await getReview(env, id);
    if (!rec) return json({ error: "Not found" }, 404, request);

    rec.adminReply = replyText || null;
    rec.adminReplyAt = replyText ? new Date().toISOString() : null;

    await putReview(env, rec);

    return json({ ok: true }, 200, request);
  } catch (e) {
    console.error("[reviews] admin reply error:", e);
    return json({ error: "Failed to save reply" }, 500, request);
  }
}

// ---- admin: delete ----
async function handleReviewsAdminDelete(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth) return auth;

  try {
    const body = await request.json().catch(() => ({}));
    const id = String(body.id || "");
    if (!REVIEW_ID_RE.test(id)) return json({ error: "Invalid input" }, 400, request);

    const deletedPhotos = await deleteReview(env, id);
    return json({ ok: true, deletedPhotos }, 200, request);
  } catch (e) {
    console.error("[reviews] admin delete error:", e);
    return json({ error: "Failed to delete review" }, 500, request);
  }
}
