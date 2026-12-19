// Wrangler entry (wrangler.toml `main`). The Worker itself is index.js, unchanged: same default handler, same named
// exports (WakeLock, BranchLock, TaskStore, AuthGuard, ...). This file adds the TimedShadow and PolicyBook classes,
// which need "cloudflare:workers" and therefore cannot be imported by index.js (the Node tests import index.js).
export * from "./index.js";
export { default } from "./index.js";
export { TimedShadow } from "./timed-shadow-entry.js";
export { PolicyBook } from "./policy-book-entry.js";
export { PcAuditInbox } from "./pc-audit-inbox-entry.js";
