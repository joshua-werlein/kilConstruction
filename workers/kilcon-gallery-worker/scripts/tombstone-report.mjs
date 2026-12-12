#!/usr/bin/env node
// Read-only tombstone report for the gallery bucket
// (docs/gallery-tombstone-maintenance.md). Makes no network calls and writes
// nothing: it reads object listings already exported to JSON files and prints,
// per gallery folder, stored / live / tombstone counts against the thresholds,
// plus the tombstones old enough to be purge candidates.
//
//   node workers/kilcon-gallery-worker/scripts/tombstone-report.mjs [--min-age-days 30] [--now ISO] page1.json [page2.json ...]
//
// Each file is one listing page: a JSON array of objects, or a Cloudflare API
// response whose `result` is that array (or `result.objects`). Each object
// needs `key` and `size`; `uploaded` or `last_modified` is used for age.
// Exit code 0: every folder is below the maintenance threshold; 1: at least
// one folder needs maintenance or is full; 2: bad input.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ALLOWED_ROOTS, FOLDER_OBJECT_LIMIT, galleryFolder } from "../src/gallery-keys.js";

// Plan a purge when a folder reaches this many stored objects.
export const MAINTENANCE_THRESHOLD = 700;

/** Pure report over listed objects. */
export function tombstoneReport(objects, { now = Date.now(), minAgeDays = 30 } = {}) {
  const folders = new Map();
  const candidates = [];
  const cutoff = now - minAgeDays * 86_400_000;
  const seen = new Set();
  for (const o of objects) {
    if (!o || typeof o.key !== "string" || seen.has(o.key)) continue;
    seen.add(o.key);
    if (!ALLOWED_ROOTS.includes(o.key.split("/")[0])) continue; // admin roots only
    const unit = galleryFolder(o.key);
    // Category-root files are one unit; label it so it is not read as the whole category.
    const folder = unit.split("/").filter(Boolean).length === 1 && unit !== "Highlights/" ? `${unit} (root files)` : unit;
    const f = folders.get(folder) ?? { folder, stored: 0, live: 0, tombstones: 0 };
    f.stored++;
    const size = Number(o.size);
    if (size > 0) f.live++;
    else {
      f.tombstones++;
      const t = new Date(o.uploaded ?? o.last_modified ?? NaN).getTime();
      if (Number.isFinite(t) && t <= cutoff) candidates.push({ key: o.key, uploaded: new Date(t).toISOString() });
    }
    folders.set(folder, f);
  }
  const rows = [...folders.values()].sort((a, b) => b.stored - a.stored || a.folder.localeCompare(b.folder))
    .map((f) => ({ ...f, status: f.stored >= FOLDER_OBJECT_LIMIT ? "FULL" : f.stored >= MAINTENANCE_THRESHOLD ? "MAINTENANCE" : "ok" }));
  candidates.sort((a, b) => a.key.localeCompare(b.key));
  return {
    folders: rows,
    totals: rows.reduce((t, r) => ({ stored: t.stored + r.stored, live: t.live + r.live, tombstones: t.tombstones + r.tombstones }),
      { stored: 0, live: 0, tombstones: 0 }),
    candidates,
    needsMaintenance: rows.some((r) => r.status !== "ok"),
    thresholds: { maintenance: MAINTENANCE_THRESHOLD, limit: FOLDER_OBJECT_LIMIT, minAgeDays },
  };
}

function pageObjects(json) {
  if (Array.isArray(json)) return json;
  if (Array.isArray(json?.result)) return json.result;
  if (Array.isArray(json?.result?.objects)) return json.result.objects;
  if (Array.isArray(json?.objects)) return json.objects;
  throw new Error("unrecognised listing format");
}

function main(argv) {
  const files = [];
  let minAgeDays = 30;
  let now = Date.now();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--min-age-days") minAgeDays = Number(argv[++i]);
    else if (argv[i] === "--now") now = new Date(argv[++i]).getTime();
    else files.push(argv[i]);
  }
  if (!files.length || !Number.isFinite(minAgeDays) || minAgeDays < 30 || !Number.isFinite(now)) {
    console.error("usage: tombstone-report.mjs [--min-age-days N>=30] [--now ISO] listing.json ...");
    return 2;
  }
  let objects = [];
  try {
    for (const f of files) objects = objects.concat(pageObjects(JSON.parse(readFileSync(f, "utf8"))));
  } catch (err) {
    console.error(`cannot read listing: ${err.message}`);
    return 2;
  }
  const r = tombstoneReport(objects, { now, minAgeDays });
  console.log(`Gallery folders: maintenance at ${r.thresholds.maintenance}, Worker refuses writes at ${r.thresholds.limit} stored objects.`);
  console.log("status       stored   live  tombstones  folder");
  for (const f of r.folders) {
    console.log(`${f.status.padEnd(12)} ${String(f.stored).padStart(6)} ${String(f.live).padStart(6)} ${String(f.tombstones).padStart(11)}  ${f.folder}`);
  }
  console.log(`totals: ${r.totals.stored} stored, ${r.totals.live} live, ${r.totals.tombstones} tombstones`);
  console.log(`purge candidates (tombstones at least ${minAgeDays} days old): ${r.candidates.length}`);
  for (const c of r.candidates) console.log(`  ${c.uploaded}  ${c.key}`);
  return r.needsMaintenance ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = main(process.argv.slice(2));
