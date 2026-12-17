// Wrangler entry (wrangler.toml `main`). The Worker itself is index.js, unchanged: same default handler, same named
// exports (WakeLock, BranchLock, TaskStore, AuthGuard, ...). This file only adds the TimedShadow Durable Object class,
// which needs "cloudflare:workers" and therefore cannot be imported by index.js (the Node tests import index.js).
export * from "./index.js";
export { default } from "./index.js";
export { TimedShadow } from "./timed-shadow-entry.js";
