// Minimal stand-in for a SQLite-backed Durable Object's storage, enough for
// FolderCapacity (gallery-mutations.js): sql.exec for its three statements and
// transactionSync. One store per Durable Object; every instance of that object
// gets a handle onto the same rows, like the old and replacement instances in
// production. fence(handle) makes that handle's calls throw, as an old
// instance's storage calls fail once it has been replaced. The real runtime
// path is covered by gallery-lock.workerd.test.mjs.
export function doStorage() {
  const rows = new Map();
  const exec = (query, ...params) => {
    const q = query.replace(/\s+/g, " ").trim();
    let out = [];
    if (q.startsWith("CREATE TABLE IF NOT EXISTS gallery_capacity")) out = [];
    else if (q === "SELECT used FROM gallery_capacity WHERE folder = ?") out = rows.has(params[0]) ? [{ used: rows.get(params[0]) }] : [];
    else if (q.startsWith("INSERT INTO gallery_capacity (folder, used) VALUES (?, ?) ON CONFLICT(folder) DO UPDATE")) rows.set(params[0], params[1]);
    else throw new Error(`unsupported SQL in fixture: ${q}`);
    return { toArray: () => out };
  };
  const handle = () => {
    const h = {
      fenced: false,
      sql: { exec: (...a) => { if (h.fenced) throw new Error("Durable Object reset (fenced)"); return exec(...a); } },
      transactionSync(fn) {
        if (h.fenced) throw new Error("Durable Object reset (fenced)");
        const before = new Map(rows);
        try { return fn(); } catch (err) { rows.clear(); for (const [k, v] of before) rows.set(k, v); throw err; }
      },
    };
    return h;
  };
  return {
    rows,
    /** A ctx for one instance of this Durable Object. */
    ctx: () => ({ storage: handle() }),
    fence: (ctx) => { ctx.storage.fenced = true; },
    /** Slots in use for a gallery folder (current epoch), or null if never counted. */
    used: (folder) => (rows.has(`1:${folder}`) ? rows.get(`1:${folder}`) : null),
  };
}
