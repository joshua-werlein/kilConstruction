// Key and prefix rules for admin gallery operations, shared by the Worker
// routes and the mutation lock (gallery-mutations.js).

export const IMAGE_EXT = /\.(jpe?g|png|webp|avif)$/i;

// roots allowed for admin operations
export const ALLOWED_ROOTS = [
  "Highlights",
  "Projects",
  "New Construction",
  "Remodels",
  "Furniture",
  "Apparel",
];

export function sanitizePrefix(raw) {
  if (!raw) return null;

  const cleaned = String(raw).replace(/\\/g, "/").trim();
  if (!cleaned) return null;

  const parts = cleaned.split("/").filter(Boolean);
  if (!parts.length) return null;

  const root = parts[0];
  if (!ALLOWED_ROOTS.includes(root)) return null;

  // no traversal / odd segments
  if (parts.some((p) => p === "." || p === "..")) return null;

  return parts.join("/");
}

export function sanitizeKey(raw) {
  const key = sanitizePrefix(raw);
  if (!key) return null;

  // Reject directory-marker "objects"
  if (key.endsWith("/")) return null;

  const parts = key.split("/").filter(Boolean);
  if (parts.length < 2) return null; // must be Root/<file> at least

  const root = parts[0];
  const file = parts[parts.length - 1] || "";
  if (!file) return null;

  // Enforce image extension for ALL gallery file operations
  if (!IMAGE_EXT.test(file)) return null;

  // Highlights must be flat: Highlights/<file> only
  if (root === "Highlights") {
    if (parts.length !== 2) return null;
    return `Highlights/${file}`;
  }

  return key;
}

// Removed admin gallery objects are replaced by a 0-byte tombstone instead of
// being deleted (gallery-mutations.js explains why). Readers treat an object
// as present only when it has bytes; uploads always reject empty files.
export const isLiveObject = (obj) => !!obj && Number(obj.size) > 0;

// Stored objects (live + tombstones) allowed in one gallery folder. The
// Worker reserves a slot in the GalleryMutationLock's durable storage before
// every create and refuses uploads and renames into a full folder
// (gallery-mutations.js, FolderCapacity). Readers list one page of 1,000 keys
// per folder (MAX_PROJECT_ITEMS and the preview scan in index.js), so a folder
// can never hold more objects than readers show.
// docs/gallery-tombstone-maintenance.md has the maintenance thresholds.
export const FOLDER_OBJECT_LIMIT = 900;

/**
 * The gallery unit a key or folder prefix belongs to, as readers list it:
 * "Root/Project/" for project folders (nested subfolders count toward their
 * project), "Highlights/", or "Root/" for files directly in a category root
 * (a root without subfolders is itself one gallery). Null outside the
 * admin roots' shape.
 */
export function galleryFolder(path) {
  const parts = String(path).split("/").filter(Boolean);
  if (!parts.length) return null;
  if (parts[0] === "Highlights") return "Highlights/";
  const isFolder = String(path).endsWith("/");
  return parts.length >= (isFolder ? 2 : 3) ? `${parts[0]}/${parts[1]}/` : `${parts[0]}/`;
}

/** True for a category-root unit ("Projects/"): only its direct files count. */
export const isRootUnit = (folder) => folder !== "Highlights/" && folder.split("/").filter(Boolean).length === 1;
