// The read-only tombstone report (scripts/tombstone-report.mjs) and the
// folder rule it shares with the Worker's write-time cap.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tombstoneReport, MAINTENANCE_THRESHOLD } from "../scripts/tombstone-report.mjs";
import { FOLDER_OBJECT_LIMIT, galleryFolder } from "../src/gallery-keys.js";

const NOW = Date.parse("2027-01-31T00:00:00Z");
const day = 86_400_000;

test("gallery folders match what readers list", () => {
  assert.equal(galleryFolder("Projects/Deck/a.jpg"), "Projects/Deck/");
  assert.equal(galleryFolder("Projects/Deck/sub/a.jpg"), "Projects/Deck/");
  assert.equal(galleryFolder("Projects/Deck/"), "Projects/Deck/");
  assert.equal(galleryFolder("Projects/Deck/sub/"), "Projects/Deck/");
  assert.equal(galleryFolder("Highlights/h.jpg"), "Highlights/");
  assert.equal(galleryFolder("Projects/a.jpg"), "Projects/", "root-level files are their own unit");
  assert.equal(galleryFolder("Furniture/"), "Furniture/");
  assert.ok(MAINTENANCE_THRESHOLD < FOLDER_OBJECT_LIMIT && FOLDER_OBJECT_LIMIT <= 900);
});

test("counts live and tombstones per folder, flags thresholds, and lists only old tombstones", () => {
  const objs = [
    ...Array.from({ length: MAINTENANCE_THRESHOLD }, (_, i) => ({ key: `Projects/Big/${i}.jpg`, size: i % 2 ? 0 : 10, uploaded: new Date(NOW - 40 * day).toISOString() })),
    { key: "Projects/Small/a.jpg", size: 0, uploaded: new Date(NOW - 5 * day).toISOString() },
    { key: "Projects/Small/b.jpg", size: 3 },
    { key: "Facebook/1/x.jpg", size: 0 }, // not an admin root
    { key: "Projects/Small/b.jpg", size: 3 }, // duplicate across pages
  ];
  const r = tombstoneReport(objs, { now: NOW });
  assert.deepEqual(r.folders.map((f) => [f.folder, f.stored, f.live, f.tombstones, f.status]), [
    ["Projects/Big/", 700, 350, 350, "MAINTENANCE"],
    ["Projects/Small/", 2, 1, 1, "ok"],
  ]);
  assert.equal(r.candidates.length, 350, "the 5-day-old tombstone is not a candidate");
  assert.ok(r.needsMaintenance);
  assert.equal(tombstoneReport(objs.slice(1), { now: NOW }).folders[0].status, "ok");
});
