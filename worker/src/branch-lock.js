// custom GitHub MCP - one write at a time per branch, across runners (TODO #77 follow-up).
// The runner's own branch lock (runner/queue.mjs, BRANCH_LOCK) only covers ONE runner. During a hand-over (~15 min
// every ~5.75 h) and in the split layout two runners serve calls at the same time, so two writes to the same branch
// could still race. Every call passes through this Worker, so the Worker takes the turn here, in a Durable Object
// (one object per owner/repo#branch), before it forwards the write to whichever runner is current.
//
// Protocol (all in memory; a Durable Object serves many requests at once while one waits):
//   POST /acquire?ticket=T&lease=MS&poll=MS -> waits up to `poll` for the turn of ticket T (first come, first served).
//        {granted: true, token, position: 0} | {granted: false, position}. A waiter must poll again before
//        `poll` + 5 s or it loses its place (a caller that went away never blocks the branch).
//   POST /release?token=X                   -> ends the holder's turn (only with its own token); the next one goes.
//   POST /leave?ticket=T                    -> a waiter gives up (timeout).
//   GET  /state                             -> {held, until, waiting} (tests / debugging).
// The holder's lease ends by itself after `lease` ms, so a Worker killed mid-call cannot hold a branch for long.
import { effectOf } from "./profiles.js";

// Lock key for a tools/call (shared with runner/queue.mjs, which re-exports it): writes lock their branch (or the whole
// repo when no branch is given); reads lock nothing. branchOnly: only writes that NAME a branch lock it.
export function lockKeyFor(msg, branchOnly = false) {
  if (!msg || msg.method !== "tools/call" || !msg.params) return null;
  const name = String(msg.params.name || "");
  const a = msg.params.arguments && typeof msg.params.arguments === "object" ? msg.params.arguments : {};
  let effect;
  try { effect = effectOf(name, a); } catch { effect = "write"; }
  if (effect === "read") return null;
  const named = a.branch || a.ref || a.head;
  if (branchOnly && (!a.owner || !a.repo || !named)) return null;
  if (!a.owner || !a.repo) return `tool:${name}`; // writes without a repo (gists, notifications...) serialise per tool
  const branch = String(named || "*").replace(/^(refs\/)?heads\//, "");
  return `${String(a.owner).toLowerCase()}/${String(a.repo).toLowerCase()}#${branch}`;
}

const GRACE_MS = 5000; // a waiter that was between two polls when its turn came keeps it this long
const MAX_LEASE_MS = 300000;
const MAX_POLL_MS = 20000;
const int = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? Math.floor(n) : d; };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

export class BranchLock {
  constructor(state, env, now = () => Date.now()) {
    this.now = now;
    this.holder = null; // { token, ticket, until, confirmed }
    this.queue = [];    // { ticket, seen, lease, wake: fn|null }
    this.timer = null;
  }

  // Ends an expired turn, drops waiters that stopped polling, and hands the turn to the next live waiter.
  pump() {
    const t = this.now();
    if (this.holder && this.holder.until <= t) this.holder = null;
    this.queue = this.queue.filter((w) => w.wake || t - w.seen <= w.poll + GRACE_MS);
    if (!this.holder && this.queue.length) {
      const w = this.queue.shift();
      const token = crypto.randomUUID();
      if (w.wake) {
        this.holder = { token, ticket: w.ticket, until: t + w.lease, confirmed: true };
        const f = w.wake; w.wake = null; f(token);
      } else {
        // between two polls: keep the turn for it a little; its next poll picks the token up (or it expires)
        this.holder = { token, ticket: w.ticket, until: t + GRACE_MS, confirmed: false, lease: w.lease };
      }
    }
    this.arm();
  }

  arm() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const t = this.now();
    let next = this.holder ? this.holder.until : Infinity;
    for (const w of this.queue) if (!w.wake) next = Math.min(next, w.seen + w.poll + GRACE_MS);
    if (next !== Infinity && (this.holder || this.queue.length)) {
      this.timer = setTimeout(() => this.pump(), Math.max(10, next - t + 5));
      // Node (tests, local tools) only: a pending expiry must not keep the process alive. Workers have no unref.
      if (this.timer && typeof this.timer.unref === "function") this.timer.unref();
    }
  }

  async fetch(request) {
    const u = new URL(request.url);
    const p = u.searchParams;
    if (u.pathname === "/state") return json({ held: !!this.holder, until: this.holder ? this.holder.until : null, waiting: this.queue.length });
    if (u.pathname === "/release") {
      const token = p.get("token") || "";
      const ok = !!(this.holder && token && this.holder.token === token);
      if (ok) this.holder = null;
      this.pump();
      return json({ released: ok });
    }
    if (u.pathname === "/leave") {
      const ticket = p.get("ticket") || "";
      this.queue = this.queue.filter((w) => w.ticket !== ticket);
      if (this.holder && this.holder.ticket === ticket && !this.holder.confirmed) this.holder = null;
      this.pump();
      return json({ left: true });
    }
    if (u.pathname !== "/acquire") return json({ error: "not found" }, 404);
    const ticket = p.get("ticket") || "";
    if (!/^[A-Za-z0-9-]{8,64}$/.test(ticket)) return json({ error: "bad ticket" }, 400);
    const lease = int(p.get("lease"), 120000, 1000, MAX_LEASE_MS);
    const poll = int(p.get("poll"), 10000, 0, MAX_POLL_MS);
    const t = this.now();
    // the caller is here now: a turn reserved for it (it was between two polls) becomes a real lease
    const mine = () => {
      if (!(this.holder && this.holder.ticket === ticket)) return null;
      if (!this.holder.confirmed) { this.holder.confirmed = true; this.holder.until = this.now() + (this.holder.lease || lease); this.arm(); }
      return json({ granted: true, token: this.holder.token, position: 0 });
    };
    this.pump();
    const had = mine();
    if (had) return had;
    let w = this.queue.find((x) => x.ticket === ticket);
    if (!w) { w = { ticket, seen: t, lease, poll, wake: null }; this.queue.push(w); }
    w.seen = t; w.lease = lease; w.poll = poll;
    this.pump();
    const got = mine();
    if (got) return got;
    if (poll === 0) return json({ granted: false, position: this.queue.indexOf(w) + 1 });
    const token = await new Promise((resolve) => {
      const timer = setTimeout(() => { if (w.wake === done) { w.wake = null; w.seen = this.now(); this.arm(); } resolve(null); }, poll);
      const done = (tok) => { clearTimeout(timer); resolve(tok); };
      w.wake = done;
    });
    if (token) return json({ granted: true, token, position: 0 });
    const i = this.queue.indexOf(w);
    return json({ granted: false, position: i < 0 ? null : i + 1 });
  }
}

// Worker side. Returns { key, token, stub } when this call holds its branch's turn, null when no lock applies, and
// { key, open: true, reason } when the lock could not be reached (fails OPEN: it coordinates writes, it is not a
// permission; the runner's own lock still serialises writes inside one runner). The caller records an open pass
// (audit field lock: "open", KV "branch_lock_open", console warning) so it is never silent. Throws BranchBusy after
// waiting `waitMs`.
export class BranchBusy extends Error {}
export function branchLockOn(env) {
  return !!(env && env.BRANCH_LOCKS) && String(env.WORKER_BRANCH_LOCK ?? "").trim().toLowerCase() !== "off";
}
export async function acquireBranch(env, msg, { now = () => Date.now() } = {}) {
  if (!branchLockOn(env)) return null;
  const key = lockKeyFor(msg, true);
  if (!key) return null;
  const waitMs = int(env.BRANCH_LOCK_WAIT_MS, 60000, 100, 105000);
  const lease = int(env.FORWARD_TIMEOUT_MS, 110000, 1000, MAX_LEASE_MS - 10000) + 10000;
  const ticket = crypto.randomUUID();
  let stub;
  const open = (reason) => ({ key, open: true, reason: String(reason || "unknown").slice(0, 120) });
  try { stub = env.BRANCH_LOCKS.get(env.BRANCH_LOCKS.idFromName(key)); } catch (e) { return open(`get: ${e && e.message}`); }
  const deadline = now() + waitMs;
  let position = null;
  for (;;) {
    const left = deadline - now();
    const poll = Math.max(0, Math.min(10000, left));
    let r;
    try {
      r = await (await stub.fetch(`https://branch-lock/acquire?ticket=${ticket}&lease=${lease}&poll=${poll}`, { method: "POST" })).json();
    } catch (e) { return open(`acquire: ${e && e.message}`); }
    if (r && r.granted) return { key, token: r.token, stub };
    if (r && r.error) return open(`acquire: ${r.error}`);
    position = r ? r.position : null;
    if (deadline - now() <= 0) {
      try { await stub.fetch(`https://branch-lock/leave?ticket=${ticket}`, { method: "POST" }); } catch {}
      throw Object.assign(new BranchBusy(`waited ${waitMs} ms for another write to ${key} to finish${position ? ` (place ${position} in line)` : ""}`), { retryMs: waitMs / Math.max(1, Number(position) || 1) });
    }
  }
}
// Records a pass without the lock: console warning (Cloudflare logs) + KV "branch_lock_open" {first_at, at, reason,
// count} for /status. The branch key is NOT stored (it names a possibly private repo); the audit line has it.
// A lost count under concurrent failures is fine: it is a signal, not a ledger.
export async function noteOpen(env, held) {
  try { console.warn(`branch lock unavailable (${held.reason}); write forwarded without the cross-runner lock`); } catch {}
  if (!env || !env.STATE) return;
  const now = new Date().toISOString();
  const prev = await env.STATE.get("branch_lock_open", "json").catch(() => null);
  const count = prev && Number.isFinite(Number(prev.count)) ? Number(prev.count) : 0;
  await env.STATE.put("branch_lock_open", JSON.stringify({ first_at: (prev && prev.first_at) || now, at: now, reason: held.reason, count: count + 1 }));
}
export async function releaseBranch(held) {
  if (!held || held.open) return;
  try { await held.stub.fetch(`https://branch-lock/release?token=${held.token}`, { method: "POST" }); } catch {}
}
