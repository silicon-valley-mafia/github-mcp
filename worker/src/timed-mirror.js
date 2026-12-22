// Timed access step 3d: mirror COMMITTED classic lifecycle changes (Stop / Resume, reset, delete) into the shadow
// object. Shadow only: classic decides everything; nothing here can change a classic answer.
//
//   noteLifecycle(env, obs)  called by classic code AFTER its profile write succeeded. Synchronous, returns nothing,
//                            never throws, never touches the binding: it only queues a bounded observation for this
//                            request. OFF (TIMED_SHADOW_MIRROR !== "on" or no TIMED_SHADOW binding) = nothing at all.
//   flushMirror(env, ctx)    called by index.js AFTER the classic response is built (outside the sign-in / state lock):
//                            hands the queued observations to ctx.waitUntil and returns at once. Never awaited, never
//                            joined; scheduling errors and rejections are swallowed. waitUntil is best effort (a lost
//                            observation is a GAP the shadow object fences and a later seed repairs), not a queue.
//
// Observation shapes (server-derived values only; no labels, bodies, tokens or profiles):
//   { kind: "stop",   stop_at }            classic data.paused.at of the Stop that was just written
//   { kind: "resume", stop_at }            data.paused.at of the Stop that was just lifted
//   { kind: "reset",  id, live }           admin reset of one connection (live = a live OAuth sign-in kept it listed)
//   { kind: "delete", id [, grant] }       the connection row was removed by classic (reconcile: + the listed grant)
//   { kind: "gate", paused, stop_at, source_at }  (reconcile only) classic's gate as read from the permissions: paused
//                                          since stop_at, or open (stop_at null); source_at = that document's updated_at
// Each carries observed_at: the committed document's own stamp (obs.at = data.updated_at) when given and readable,
// else the Worker's clock right after the classic commit (orders it against delayed seeds).
//
// Variables (deploy-time Worker variables; none of them is in wrangler.toml, the settings table or the admin page):
//   TIMED_SHADOW_MIRROR   exactly "on" (and the binding present) = the mirror, the reconcile and the shadow admin
//                         routes are on; anything else = off (the default).
//   TIMED_SHADOW_SAMPLE   3f: the share of already-made classic decisions (tools/list, tools/call, /wake, files links)
//                         handed to the shadow object for comparison (src/timed-tap.js): a plain decimal in (0, 1],
//                         e.g. "0.05"; unset, "0" or anything else = no sampling (the default). Needs the mirror on.
//   TIMED_SHADOW_COHORT   3f: empty / unset = every connection; else a comma list of at most 200 connection ids
//                         (16 hex each) that may be sampled; an invalid list = no sampling.

export const MIRROR_MAX = 64; // observations per request (an emergency Stop is ONE observation, not one per row)
const QUEUE = Symbol.for("timed.mirror.queue");
const KINDS = new Set(["stop", "resume", "reset", "delete", "gate"]);
const ISO = (s) => typeof s === "string" && Number.isFinite(Date.parse(s)) && new Date(Date.parse(s)).toISOString() === s;
const CONN = /^[a-f0-9]{16}$/;

export function mirrorOn(env) {
  try { return !!env && env.TIMED_SHADOW_MIRROR === "on" && !!env.TIMED_SHADOW && typeof env.TIMED_SHADOW.idFromName === "function"; } catch { return false; }
}

// Called once per request by index.js before classic runs. Returns the env THIS request hands to classic and to
// flushMirror: while the mirror is on, a fresh per-request object (Object.create(env), the same shape wrapState and
// withSettings already give classic) that owns the queue; classic's own derived envs (state lock) inherit it. The
// shared env is never written (3b-3: without AUTH_GUARD and saved settings env is the isolate-wide object, and two
// overlapping requests swapped queues there). Off -> env itself, unchanged.
export function mirrorScope(env) {
  try {
    if (!mirrorOn(env)) return env;
    const scope = Object.create(env);
    Object.defineProperty(scope, QUEUE, { value: [], configurable: true });
    return scope;
  } catch { return env; } // never affects classic
}

export function validObservation(o, now = Date.now()) {
  if (!o || typeof o !== "object" || !KINDS.has(o.kind) || !ISO(o.observed_at)) return false;
  const keys = Object.keys(o).sort().join(",");
  if (o.kind === "stop" || o.kind === "resume") return keys === "kind,observed_at,stop_at" && ISO(o.stop_at) && Date.parse(o.stop_at) <= Date.parse(o.observed_at) && Date.parse(o.observed_at) <= now + 60000;
  if (o.kind === "gate") return keys === "kind,observed_at,paused,source_at,stop_at" && typeof o.paused === "boolean" && Date.parse(o.observed_at) <= now + 60000 && ISO(o.source_at) && Date.parse(o.source_at) <= Date.parse(o.observed_at)
    && (o.paused ? ISO(o.stop_at) && Date.parse(o.stop_at) <= Date.parse(o.source_at) : o.stop_at === null);
  if (o.kind === "reset") return keys === "id,kind,live,observed_at" && CONN.test(o.id) && typeof o.live === "boolean";
  if (keys === "grant,id,kind,observed_at") return o.kind === "delete" && CONN.test(o.id) && typeof o.grant === "string" && o.grant.length <= 64 && /^\d+\.\d+(_\d+\.\d+)*$/.test(o.grant);
  return keys === "id,kind,observed_at" && CONN.test(o.id);
}

export function noteLifecycle(env, obs) {
  try {
    if (!mirrorOn(env)) return;
    const q = env[QUEUE];
    if (!Array.isArray(q) || q.length >= MIRROR_MAX) return; // no scope (or full) = not observed: a gap, fenced later
    // obs.at = the stamp of the permissions document that committed the change (data.updated_at). When it is a
    // readable time that is not in the future (and not before the Stop it belongs to) it IS the observation time, so
    // the shadow's mark equals the document version: a seed read from that same document is not taken for older, and a
    // Resume's instant (the cutoff of gap recovery) is when classic's gate really opened, not when the write was
    // acknowledged. Else: the clock, as before.
    const { at, ...rest } = obs || {};
    const nowIso = new Date().toISOString();
    const o = { ...rest, observed_at: ISO(at) && Date.parse(at) <= Date.parse(nowIso) && (!(rest.kind === "stop" || rest.kind === "resume") || (ISO(rest.stop_at) && Date.parse(rest.stop_at) <= Date.parse(at))) ? at : nowIso };
    if (validObservation(o)) q.push(o);
  } catch { /* never affects classic */ }
}

// The request id of an observation is derived from its content, so a retried delivery is a replay, never a second
// effect (the object also orders by observed_at / stop_at, never by arrival).
export function mirrorRequestId(o) {
  if (o.kind === "stop" || o.kind === "resume") return `mirror:${o.kind}:all:${Date.parse(o.stop_at)}:${Date.parse(o.observed_at)}`;
  const t = o.observed_at;
  const tail = o.kind === "reset" ? `:${o.live ? "live" : "gone"}` : o.kind === "gate" ? `:${o.paused ? Date.parse(o.stop_at) : "open"}` : o.kind === "delete" && typeof o.grant === "string" ? `:g${o.grant}` : "";
  return `mirror:${o.kind}:${o.id || "all"}:${Date.parse(t)}${tail}`;
}

// ---------- bounded background reconciliation (5-minute cron; only while the mirror is on) ----------
// Learns what the hooks do not see (OAuth revoke, the sign-in sweep, edits, lost observations) from classic itself:
//   1. connections holding a live SHADOW grant that classic no longer knows (row gone and not a client key = revoked /
//      ended sign-in) -> a delete observation, every run (live grants are few: bounded by the model's active ceiling)
//   2. a rotating window of `batch` classic connections -> one seed (stored row or null = inherits)
// Worst-case lag: a revoke / ended sign-in = 1 run (5 min) while live grants <= batch, else ceil(live / batch) runs;
// any other classic change = ceil(connections / batch) runs (x 5 min).
// input: { data (classic profiles, read once), known (Set of ids classic knows: rows + client key ids), defaultTier,
//          batch, now, liveOAuth }. Returns a summary (counts only: deleted, seeded, skipped, seed_refused) or null
//          when off. Never throws.
// 3b-3: liveOAuth() -> Set of connection ids whose OAuth sign-in is alive in classic's OAuth store (oauth_grant:*),
//   or null when that store cannot be read completely. A live sign-in can exist without a profile row (a reset of a
//   pre-index row, an import / restore / deploy that replaced the rows): it is NOT revoked. null -> no deletes this run.
// 3b-3: deletes are idempotent per OUTSTANDING GRANT: a delivered delete is remembered (KV RECON_DELETES_KEY, bounded
//   by the live shadow grants) and not sent again for RECON_RESEND_MS while the object keeps listing that same grant.
//   Review item 4: the memory is pruned on every successful listing; a later grant of the same connection is new.
export const RECON_DELETES_KEY = "timed_recon_deletes";
// Re-review item 3: which classic rows were issued by an OAuth sign-in, remembered by the reconcile itself (KV, written
// only while the mirror is on; classic's own documents are not touched). Classic's markers do not last: the "OAuth: "
// label goes with a rename, and a revoke removes the index entry while a renamed row stays. An id is added while
// classic still shows it as a sign-in (index, label, or alive in the OAuth store) - which is the case in every run that
// can seed it, so before any shadow grant exists on it - and kept for as long as its row exists.
export const RECON_OAUTH_KEY = "timed_recon_oauth";
// Third review item 3: sign-ins whose provenance could not be recorded yet. Written BEFORE the provenance write is
// tried, so the exclusion from seeding outlives the run even when classic stops marking the row as a sign-in (rename +
// revoke) before the retry. An id leaves it only when it is recorded, or retired (no row, no grant, not live).
export const RECON_PENDING_KEY = "timed_recon_oauth_pending";
export const RECON_RESEND_MS = 24 * 3600 * 1000;
// Review item 3: `oauth` = Set of KNOWN ids whose classic row belongs to an OAuth sign-in. A row is not proof of a
//   live sign-in (classic removes the grant first and the row later, at worst at the 6-hour sweep), so these ids are
//   checked against liveOAuth() exactly like rowless ones: grant gone -> delete in this run. Client keys and rows of
//   other connections are never in `oauth`. Any candidate + live-ness unknown (null / no liveOAuth) -> no delete.
//   `oauthSeen` = Set of row ids classic shows as an OAuth sign-in in THIS run (also the ones too young to judge);
//   they are added to the remembered set (RECON_OAUTH_KEY). A remembered id that classic no longer shows as one
//   (renamed and de-indexed by a revoke) is judged like `oauth`. `keyIds` = client-key ids: never remembered / judged.
export async function reconcileTick(env, { data, known, oauth, oauthSeen, keyIds, defaultTier, batch, now = Date.now(), liveOAuth }) {
  try {
    if (!mirrorOn(env)) return null;
    const ns = env.TIMED_SHADOW;
    const stub = ns.get(ns.idFromName("timed-shadow"));
    const at = new Date(now).toISOString();
    const out = { deleted: 0, seeded: 0, skipped: 0, seed_refused: 0 };
    const live = await stub.command({ type: "active_connections" });
    const listedOk = !!live && live.ok === true && Array.isArray(live.ids);
    if (!listedOk) out.partial = true;
    const ids = listedOk ? live.ids.filter((x) => CONN.test(x)) : [];
    // which grant is outstanding per listed connection (the object's "generation.seq"); "" = the listing does not say
    const gkey = (id) => { const g = listedOk && live.grants && typeof live.grants === "object" ? live.grants[id] : null; return typeof g === "string" ? g : ""; };
    const viaOAuth = new Set(oauth instanceof Set ? oauth : []);
    const seenNow = oauthSeen instanceof Set ? oauthSeen : new Set(), keys = keyIds instanceof Set ? keyIds : new Set();
    const rows = data && typeof data === "object" && data.connections && typeof data.connections === "object" ? data.connections : null;
    let remembered = null, pending = null; // null = could not be read: nothing is forgotten in this run
    if (env.STATE && rows) {
      try { const v = await env.STATE.get(RECON_PENDING_KEY, "json"); pending = Array.isArray(v) ? v.filter((x) => typeof x === "string" && CONN.test(x)) : []; } catch { pending = null; }
      try { const v = await env.STATE.get(RECON_OAUTH_KEY, "json"); remembered = Array.isArray(v) ? v.filter((x) => typeof x === "string" && CONN.test(x)) : []; } catch { remembered = null; }
    }
    if (env.STATE && rows && (pending === null || remembered === null)) out.partial = true;
    const rowOf = (x) => !!rows && Object.prototype.hasOwnProperty.call(rows, x);
    const pend0 = new Set(pending || []);
    // was a sign-in (recorded, or still waiting to be recorded), classic no longer says so
    for (const x of [...(remembered || []), ...pend0]) if (rowOf(x) && !keys.has(x) && !seenNow.has(x)) viaOAuth.add(x);
    let gone = ids.filter((x) => !known.has(x) || viaOAuth.has(x)), determined = true; // determined: `gone` is classic's real answer
    let signedIn = null, asked = false;
    const askOAuth = async () => { if (!asked) { asked = true; if (typeof liveOAuth === "function") { try { signedIn = await liveOAuth(); } catch { signedIn = null; } } } return signedIn; };
    if (gone.length) {
      await askOAuth();
      determined = signedIn instanceof Set;
      gone = determined ? gone.filter((x) => !signedIn.has(x)) : []; // unknown -> end nothing
    }
    // Round 3 item 3: provenance is forgotten only on POSITIVE evidence that nothing is outstanding. One profile
    // snapshot without the row proves nothing (KV may serve an older document): an id is kept while it has a row, OR
    // an outstanding shadow grant (listed), OR is live in the OAuth store - and also while the listing or the OAuth
    // store could not be read. Forgotten only when none of them holds.
    let tracked = new Set(), pendNext = new Set(pend0); // tracked: the ids whose provenance IS recorded when this run seeds
    if (remembered) {
      const listed = new Set(ids), base = [...new Set([...remembered, ...pend0])];
      if (listedOk && base.some((x) => !keys.has(x) && !rowOf(x) && !listed.has(x))) await askOAuth();
      const known3 = signedIn instanceof Set;
      const keep = new Set(base.filter((x) => !keys.has(x) && (rowOf(x) || !listedOk || listed.has(x) || !known3 || signedIn.has(x))));
      for (const x of seenNow) if (rowOf(x) && !keys.has(x)) keep.add(x);
      if (known3) for (const x of signedIn) if (rowOf(x) && !keys.has(x)) keep.add(x);
      const nextIds = [...keep].sort();
      tracked = new Set(remembered);
      // Third review item 3: every id about to be recorded for the first time is put on the pending list FIRST; a
      // retired pending id (not kept) leaves it. The pending list is rewritten only when it changes.
      let storedP = pending ? JSON.stringify([...pend0].sort()) : null;
      const putPending = async (set) => {
        const body = JSON.stringify([...set].sort());
        if (storedP === null || body === storedP) return;
        try { await env.STATE.put(RECON_PENDING_KEY, body); storedP = body; } catch { out.partial = true; }
      };
      pendNext = new Set([...pend0].filter((x) => keep.has(x)));
      for (const x of nextIds) if (!tracked.has(x)) pendNext.add(x);
      await putPending(pendNext);
      if (JSON.stringify(nextIds) !== JSON.stringify(remembered)) { try { await env.STATE.put(RECON_OAUTH_KEY, JSON.stringify(nextIds)); tracked = keep; } catch { out.partial = true; } }
      pendNext = new Set([...pendNext].filter((x) => !tracked.has(x)));
      await putPending(pendNext);
    }
    // A sign-in whose provenance is not recorded (first write refused, or the list could not be read) is NOT seeded:
    // without the record a later rename + revoke would go unnoticed. That holds ACROSS runs: an id that was pending
    // when this run began is not seeded in this run either, whatever classic's document says about it now (it is
    // seeded from the run after the one that recorded it). Pending list unreadable -> who is excluded is unknown: only
    // client keys are seeded. Classic's document is not touched.
    const untracked = (x) => !keys.has(x) && ((env.STATE && rows && pending === null) || pend0.has(x) || pendNext.has(x)
      || ((seenNow.has(x) || (oauth instanceof Set && oauth.has(x))) && !tracked.has(x)));
    // Review item 5: classic's gate (data.paused, read with the permissions) against the shadow gate from the
    // listing. Different, or the shadow marked a gap (a missed Stop / Resume) -> ONE gate snapshot observation; the
    // object orders it against newer Stop / Resume observations and never revives an ended grant.
    const g = listedOk && live.gate && typeof live.gate === "object" ? live.gate : null;
    const p = data && typeof data === "object" ? data.paused : undefined;
    const pausedAt = p && typeof p === "object" && ISO(p.at) && Date.parse(p.at) <= now ? p.at : null;
    // re-review item 5: the snapshot is VERSIONED by the document's own stamp (data.updated_at), not by this run's
    // clock; a document without a readable stamp is no evidence of the gate's state: nothing is sent.
    const docAt = data && typeof data === "object" && ISO(data.updated_at) && Date.parse(data.updated_at) <= now ? data.updated_at : null;
    if (g && docAt && (!p || (pausedAt && Date.parse(pausedAt) <= Date.parse(docAt)))) { // a `paused` that cannot be read = unknown: nothing sent
      const want = pausedAt !== null;
      // Round 3 item 5a: also when both AGREE but the document is newer than the newest gate version the shadow holds:
      // the object then only records that version (no epoch change, no grant ended), so an OLDER contrary document
      // delivered later is refused.
      const newer = !(typeof g.seen === "string" && ISO(g.seen) && Date.parse(g.seen) >= Date.parse(docAt));
      if (g.state === "gap" || g.stop_active !== want || (want && g.stop_at !== pausedAt) || newer) {
        const o = { kind: "gate", paused: want, stop_at: pausedAt, source_at: docAt, observed_at: at };
        let r = null;
        try { r = await stub.command({ type: "mirror", request_id: mirrorRequestId(o), observation: o }); } catch { r = null; }
        out.gate = r && typeof r.mirror === "string" ? r.mirror : "refused";
        if (r?.ok === false) out.partial = true;
      }
    }
    if (listedOk) { // a failed listing changes nothing (no deletes, the memory is left alone)
      let sent = {};
      try { const v = env.STATE ? await env.STATE.get(RECON_DELETES_KEY, "json") : null; if (v && typeof v === "object" && !Array.isArray(v)) sent = v; } catch { out.partial = true; }
      // Pruned on EVERY successful listing, the empty one included: an entry lives only while its deletion is still
      // outstanding = the id is still listed with the SAME grant, classic still does not know it, and it is fresh.
      // A connection that left the listing (or came back to classic, or holds another grant) starts from nothing, so
      // its next revocation is sent. Entries: { t: sent at (ms), g: grant key }; a bare number (older format) = g "".
      const listed = new Set(ids), goneSet = new Set(gone), next = {};
      for (const [id, e] of Object.entries(sent)) {
        const t = typeof e === "number" ? e : e && typeof e === "object" ? e.t : NaN, g = e && typeof e === "object" && typeof e.g === "string" ? e.g : "";
        if (listed.has(id) && g === gkey(id) && (!determined || goneSet.has(id)) && Number.isFinite(t) && t <= now && now - t < RECON_RESEND_MS) next[id] = { t, g };
      }
      const todo = gone.filter((x) => !Object.prototype.hasOwnProperty.call(next, x));
      out.skipped = gone.length - todo.length;
      for (const id of todo.slice(0, batch)) {
        // re-review item 4: the delete names the grant this run LISTED; the object applies it only to that grant
        const o = { kind: "delete", id, observed_at: at, ...(gkey(id) ? { grant: gkey(id) } : {}) };
        let r;
        try { r = await stub.command({ type: "mirror", request_id: mirrorRequestId(o), observation: o }); } catch { out.partial = true; continue; } // not delivered: retried next run
        if (r && r.mirror === "stale_grant") { out.stale_grant = (out.stale_grant || 0) + 1; continue; } // the grant changed since the listing: nothing done, nothing remembered, judged afresh next run
        // Only a missing row or a superseded generation is terminal for the
        // named grant. Storage outages and other refusals retry next tick.
        if (r?.available === false) { out.partial = true; continue; }
        if (r?.ok === true) out.deleted += 1;
        else {
          out.partial = true;
          if (!gkey(id) || r?.ok !== false || r.mirror !== "refused" ||
              !["unknown_connection", "stale_generation"].includes(r.receipt?.code)) continue;
        }
        next[id] = { t: now, g: gkey(id) };
      }
      const canon = (o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));
      if (env.STATE && canon(next) !== canon(sent)) { try { await env.STATE.put(RECON_DELETES_KEY, JSON.stringify(next)); } catch { out.partial = true; } }
    }
    // an ended sign-in whose row classic has not removed yet is not re-read in the run that ends it
    const ended = new Set(gone);
    const all = [...known].filter((x) => CONN.test(x) && !ended.has(x) && !untracked(x)).sort();
    if (all.length) {
      const run = Math.floor(now / 300000), start = (run * batch) % all.length;
      const pick = [...new Set(Array.from({ length: Math.min(batch, all.length) }, (_, i) => all[(start + i) % all.length]))];
      const conns = (data && data.connections) || {};
      // The object takes at most ITS bulk_rows rows per seed (stated by its listing; batch may be up to 1000): the
      // window goes out in chunks of that size, each with its own request id. Limit not stated (listing failed or an
      // older object) -> one command, as before. A refused or undelivered chunk is COUNTED, never taken for seeded.
      const lim = listedOk && Number.isSafeInteger(live.bulk_rows) && live.bulk_rows >= 1 ? live.bulk_rows : pick.length;
      // Review item 6: the rows' freshness is the permissions document's OWN last-write stamp (data.updated_at, set by
      // every classic save), not this run's clock. No readable stamp -> none is sent, and the object then never lets
      // this seed replace a row whose last observation is a newer reset / delete.
      const src = data && typeof data === "object" && ISO(data.updated_at) && Date.parse(data.updated_at) <= now ? { source_at: data.updated_at } : {};
      for (let i = 0; i < pick.length; i += lim) {
        const part = pick.slice(i, i + lim);
        let r = null;
        try {
          r = await stub.command({ type: "seed", request_id: `recon:${run}:${start}:${i}`, snapshot_at: at, ...src, default_tier: defaultTier,
            rows: part.map((id) => ({ id, classic: Object.prototype.hasOwnProperty.call(conns, id) ? conns[id] : null })) });
        } catch { r = null; }
        if (r?.counts?.unsynchronized || r?.counts?.stale_snapshot) out.partial = true;
        if (r && r.ok) {
          const n = r.counts?.unsynchronized;
          if (Number.isSafeInteger(n) && n > 0 && n <= part.length) {
            out.unsynchronized = (out.unsynchronized || 0) + n;
            out.seeded += part.length - n;
          } else out.seeded += part.length;
        } else out.seed_refused += part.length;
      }
    }
    if (asked && !(signedIn instanceof Set)) out.partial = true;
    return out;
  } catch { return null; }
}

// 3e: the ONE place a caller outside this module gets the shadow object from (the binding is named only here)
export function shadowStub(env) { const ns = env.TIMED_SHADOW; return ns.get(ns.idFromName("timed-shadow")); }
// 3e: the last run's summary (counts and outcome codes only) is left in the shadow object for the admin status route.
// Best effort, mirror on only, after the run; a failure changes nothing and is never reported anywhere.
export async function noteReconcile(env, out) {
  try {
    if (!mirrorOn(env)) return;
    const ns = env.TIMED_SHADOW;
    await ns.get(ns.idFromName("timed-shadow")).command({ type: "reconcile_note", summary: out && typeof out === "object" ? out : { failed: true } });
  } catch { /* not noted */ }
}

// 3f-1: the sampled-observation RPC of timed-tap.js. Returns the object's promise (or throws); the tap catches both
// and never awaits it on the request path. The vocabularies are the object's own (pinned by a test).
export const OBSERVE_KINDS = Object.freeze(["list", "call", "files", "wake"]);
export const OBSERVE_REASONS = Object.freeze(["ok", "connection_off", "connection_disabled", "connection_expired", "tool_denied", "tool_not_allowed", "tier_too_low", "repo_not_allowed",
  "branch_not_allowed", "path_denied", "workflow_not_allowed", "api_not_allowed", "bad_arguments", "code_locked", "full_app_off", "full_app_not_allowed", "full_app_policy", "user_signin_off",
  "rate_limited", "other"]);
export function observeShadow(env, obs) { return shadowStub(env).command({ type: "observe", observation: obs }); }

export function flushMirror(env, ctx) {
  let q;
  try { q = mirrorOn(env) ? env[QUEUE] : null; } catch { q = null; }
  if (!Array.isArray(q) || q.length === 0) return;
  if (!ctx || typeof ctx.waitUntil !== "function") return; // nowhere to hand it: not observed (a gap), never awaited
  const items = q.splice(0, q.length);
  try {
    const p = (async () => {
      const ns = env.TIMED_SHADOW;
      const stub = ns.get(ns.idFromName("timed-shadow"));
      for (const o of items) {
        try { await stub.command({ type: "mirror", request_id: mirrorRequestId(o), observation: o }); } catch { /* best effort */ }
      }
    })().catch(() => {});
    ctx.waitUntil(p);
  } catch { /* no ctx / waitUntil refused: dropped (a gap) */ }
}
