// Follows the Gallery Worker's paged project lists.
//
// The Worker answers at most a bounded number of folders per request. When
// more remain it adds `next`; the caller asks again with ?after=<next>. An
// older Worker never sends `next`, so one request is the whole list there.
//
// Returns { items, ok, complete, pages }:
//   ok        the first page loaded (otherwise items is empty)
//   complete  every page loaded; false when a later page failed, the page cap
//             was reached or the Worker repeated a position (callers must not
//             treat a missing item as "does not exist" when complete is false)

export const MAX_GALLERY_LIST_PAGES = 10;

/**
 * @param {(url: string) => Promise<Response | null>} fetchPage
 * @param {string} baseUrl  e.g. "https://kilcon.work/api/gallery-api?list=projects"
 * @param {(json: any) => unknown} pick  selects the item array from a page
 * @param {number} [maxPages]
 */
export async function fetchGalleryListPages(fetchPage, baseUrl, pick, maxPages = MAX_GALLERY_LIST_PAGES) {
  const items = [];
  const seen = new Set();
  let after = null;
  for (let page = 0; page < maxPages; page++) {
    const url = new URL(baseUrl);
    if (after !== null) url.searchParams.set("after", after);
    let json = null;
    try {
      const res = await fetchPage(url.toString());
      if (res && res.ok && (res.headers.get("content-type") || "").includes("application/json")) {
        json = await res.json();
      }
    } catch {
      json = null;
    }
    if (!json || typeof json !== "object") {
      return { items, ok: page > 0, complete: false, pages: page };
    }
    const arr = pick(json);
    if (Array.isArray(arr)) items.push(...arr);
    const next = typeof json.next === "string" && json.next ? json.next : null;
    if (!next) return { items, ok: true, complete: true, pages: page + 1 };
    if (seen.has(next)) return { items, ok: true, complete: false, pages: page + 1 };
    seen.add(next);
    after = next;
  }
  return { items, ok: true, complete: false, pages: maxPages };
}
