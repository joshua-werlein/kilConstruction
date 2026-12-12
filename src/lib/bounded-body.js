// Reads a request body with a real byte ceiling before it is parsed.
// A declared Content-Length over the limit is refused without reading; a body
// without one (chunked) is counted as it arrives and cut off past the limit.
// Returns the bytes, or null when the body is too large or the length invalid.

export const LOGIN_FORM_MAX_BYTES = 8 * 1024;
export const ADMIN_JSON_MAX_BYTES = 64 * 1024;

/**
 * @param {Request} request
 * @param {number} maxBytes
 * @returns {Promise<Uint8Array | null>}
 */
export async function readBoundedBytes(request, maxBytes) {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d{1,15}$/.test(declared.trim()) || Number(declared) > maxBytes)) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
  return out;
}

/** Bounded form parse (urlencoded or multipart). Null when too large; throws if malformed. */
export async function readBoundedForm(request, maxBytes) {
  const bytes = await readBoundedBytes(request, maxBytes);
  if (!bytes) return null;
  return new Response(bytes, { headers: { "content-type": request.headers.get("content-type") || "" } }).formData();
}

/** Bounded JSON parse. Null when too large; throws if malformed. */
export async function readBoundedJson(request, maxBytes) {
  const bytes = await readBoundedBytes(request, maxBytes);
  if (!bytes) return null;
  return JSON.parse(new TextDecoder().decode(bytes));
}
