# R2 conditional-write verification (isolated)

The Gallery Worker's admin writes are write-once conditional PUTs
(`src/gallery-mutations.js`, since 2026-12-08). Their safety depends on the
R2 Workers binding enforcing two conditions on `put()` when the write
commits:

| Condition | Used for |
|---|---|
| `If-None-Match: *` (Headers) | create-only: uploads and rename copies. Must refuse a live object **and** a 0-byte tombstone. |
| `{ etagMatches: <etag of the live version read> }` | tombstone (delete) exactly that live version |

The Worker no longer uses upload times (`uploadedBefore` / `uploadedAfter`).
R2 does not promise unique upload times, which was review finding H2. The
check records upload times and `version` strings only as evidence. A pass does
not depend on them, and the run cannot prove that timestamps are unique.

Cloudflare documents the S3-side guarantee: the condition "is always evaluated
against the committed state of the bucket at the moment the write commits",
and `If-None-Match: *` is safe for create-once semantics. It does not state
this for the Workers binding's `onlyIf`. This procedure checks the binding on
real R2, including writes whose body is still streaming while another caller
changes the key. It does this **without touching any production bucket**.

A finite run supplements the documented guarantee; it cannot prove every
interleaving. The two-key safety (review finding H1) comes from the algorithm,
which never writes over an existing key. It is covered by
`test/gallery-overlap.test.mjs`, not by this check.

Locally, `test/r2-conditional.test.mjs` runs the check against Miniflare
twice. The Node proxy run cannot hold a body. The workerd run holds bodies.
Both must pass.

## Safety rails

- `wrangler.toml` binds only `kilcon-r2-conditional-test`. A test refuses any
  other bucket name, and any routes, Durable Objects or D1 in this config.
- `check.js` refuses to run unless the bucket's whole inventory fits in **one**
  list page and every key is under `r2-conditional-check/`. A truncated first
  page is refused outright. Before 2026-12-08, the guard missed a foreign key on
  page two. The regression test covers 1,000 test keys plus `z-real-data.jpg`.
- Writes only under `r2-conditional-check/<random run id>/`. It deletes only
  that prefix at the end, then lists it again and reports `cleanup`.
- Run with `wrangler dev --remote` only: no deployment, no route, no
  `workers.dev` URL. Never run `wrangler deploy` with this config.

## Procedure (owner; creating the bucket needs owner approval)

Run from the repository root, with the KIL account selected. Use the
candidate whose fingerprint is recorded in `docs/security-remediation-2026-12-06.md`.

1. Record the identity: the candidate fingerprint (recipe in
   `docs/review-package-cas-2026-12-07.md`), `npx wrangler --version`,
   `node --version`, and the SHA-256 of `check.js` and `wrangler.toml` in this
   folder.
2. Create the dedicated test bucket (a new R2 resource in the KIL account; free
   tier). Confirm it is empty:
   ```sh
   CLOUDFLARE_ACCOUNT_ID=8481dbc471ac3a4aa14cc26ea366f956 npx wrangler r2 bucket create kilcon-r2-conditional-test
   ```
3. Start the check Worker against real R2:
   ```sh
   CLOUDFLARE_ACCOUNT_ID=8481dbc471ac3a4aa14cc26ea366f956 npx wrangler dev --remote --config workers/kilcon-gallery-worker/r2-conditional-check/wrangler.toml --port 8799
   ```
4. In a second terminal, save the **full** response:
   ```sh
   curl -s -X POST http://127.0.0.1:8799/run -o r2-check-result.json -w "%{http_code}\n"
   ```
   Expected: HTTP 200, `"pass": true`, both `held ...` results with
   `held=true`, and `"cleanup": {"objectsLeft": 0}`.
5. Stop `wrangler dev`, then delete the test bucket. It is empty after the run:
   ```sh
   CLOUDFLARE_ACCOUNT_ID=8481dbc471ac3a4aa14cc26ea366f956 npx wrangler r2 bucket delete kilcon-r2-conditional-test
   ```
6. Keep `r2-check-result.json`, the identity from step 1 and the bucket
   deletion output in the release evidence folder.

## Reading the result

- **All pass, held=true:** the binding enforces both conditions at commit time.
  This gate is satisfied; the other release gates still apply.
- **`held=false`:** the run did not exercise streaming bodies, so the gate is
  **not** satisfied. Check that it ran under `wrangler dev --remote`.
- **Any "refuses" check fails** (for example, create-only stores over a
  tombstone, or a stale tombstone is stored): the condition is not enforced.
  **NO-GO.** The Worker's safety argument does not hold on real R2.
- **A held check fails** (both writes stored, or the surviving bytes are not the
  stored writer's): commit-time evaluation does not hold. **NO-GO.**
- **`info:` lines** are evidence only. They show whether a competing write
  waited for the held body (either answer is safe), upload-time precision and
  collisions, `version` uniqueness, and the shared tombstone etag.
- **"refusing to run"**: the bucket is not an empty dedicated test bucket, or
  the wrong bucket was bound. Stop and check `wrangler.toml`.
- **`cleanup` not `{ "objectsLeft": 0 }`**: list the run prefix and remove only
  those objects before deleting the bucket.
