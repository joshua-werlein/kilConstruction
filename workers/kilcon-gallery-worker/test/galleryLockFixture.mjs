// In-process GALLERY_LOCK for Node tests: the real GalleryMutationLock class
// (src/gallery-mutations.js), one instance per bucket, like the single global
// Durable Object in production (every request shares it). getPlatformProxy cannot run a Durable Object
// defined by the same Worker, so the runtime path is covered separately by
// gallery-lock.workerd.test.mjs.
// Needs the cloudflare:workers shim (npm run test:gallery-worker loads it).
import { GalleryMutationLock } from "../src/gallery-mutations.js";
import { doStorage } from "./doStorageFixture.mjs";

export function lockNamespace(bucket, storage = doStorage()) {
  const instance = new GalleryMutationLock(storage.ctx(), { GALLERY_BUCKET: bucket });
  return { idFromName: (name) => ({ name }), get: () => instance };
}

const shared = new WeakMap();
const lockFor = (bucket) => {
  if (!shared.has(bucket)) shared.set(bucket, lockNamespace(bucket));
  return shared.get(bucket);
};

/**
 * Builds a test env: base bindings with the proxy's GALLERY_LOCK placeholder
 * replaced by a working lock. Pass GALLERY_LOCK: null in overrides to test a
 * missing binding, or a namespace to share one lock between envs.
 */
export function withLock(base, overrides) {
  const env = { ...base, GALLERY_LOCK: undefined, ...overrides };
  if (env.GALLERY_LOCK === undefined && env.GALLERY_BUCKET) env.GALLERY_LOCK = lockFor(env.GALLERY_BUCKET);
  return env;
}
