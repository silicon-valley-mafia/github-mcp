// Agent review G27 / G28 (2026-12-13): downloads from a link the agent gives (fetch_url, write_binary url,
// upload_release_asset url) must never reach this machine or a private network.
// The old checks looked at the host name (and fetch_url also resolved it once), then let fetch resolve it AGAIN to
// connect: a DNS answer that changes in between (DNS rebinding) got through, and write_binary / upload_release_asset
// only had a host-name regex. guardedFetch checks every address at CONNECT time (the socket's own DNS lookup), so
// what is checked is what is connected to. Redirects are handled by the callers (redirect: "manual"), each hop goes
// through here again.
import https from "node:https";
import dns from "node:dns";
import { Readable } from "node:stream";
import { isPrivateIp, isPrivateHost } from "./url-tools.mjs";

export class PrivateAddressError extends Error {
  constructor(host) { super(`url points to a local or private address (${host})`); this.code = "EPRIVATEADDR"; }
}

/** A net/tls `lookup` that refuses when ANY address of the name is private (no partial answers). */
export function guardedLookup(resolve = (host, opts, cb) => dns.lookup(host, opts, cb)) {
  return function lookup(hostname, options, cb) {
    if (typeof options === "function") { cb = options; options = {}; }
    const opts = typeof options === "number" ? { family: options } : { ...(options || {}) };
    resolve(hostname, { ...opts, all: true }, (err, addrs) => {
      if (err) return cb(err);
      const list = (Array.isArray(addrs) ? addrs : [{ address: addrs, family: opts.family || 4 }]).filter((x) => x && x.address);
      if (!list.length) return cb(Object.assign(new Error(`could not resolve ${hostname}`), { code: "ENOTFOUND" }));
      if (list.some((x) => isPrivateIp(x.address))) return cb(new PrivateAddressError(hostname));
      if (opts.all) return cb(null, list);
      return cb(null, list[0].address, list[0].family);
    });
  };
}

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/** fetch-like (https only): (url, { method, headers, body, signal }) -> Response. Never follows redirects. */
export function makeGuardedFetch({ resolve, request = https.request } = {}) {
  const lookup = guardedLookup(resolve);
  return (url, init = {}) => new Promise((ok, fail) => {
    let u;
    try { u = new URL(String(url)); } catch { fail(new Error("bad url")); return; }
    if (u.protocol !== "https:") { fail(new Error("url (and every redirect) must be https://")); return; }
    if (isPrivateHost(u.hostname.replace(/^\[|\]$/g, ""))) { fail(new PrivateAddressError(u.hostname)); return; }
    const headers = {};
    if (init.headers) for (const [k, v] of new Headers(init.headers)) headers[k] = v;
    const req = request(u, { method: init.method || "GET", headers, lookup, signal: init.signal }, (res) => {
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) v.forEach((x) => h.append(k, x)); else if (v !== undefined) h.set(k, String(v));
      }
      const status = res.statusCode || 0;
      if (NULL_BODY.has(status)) { res.resume(); ok(new Response(null, { status, headers: h })); return; }
      ok(new Response(Readable.toWeb(res), { status, headers: h }));
    });
    req.on("error", (e) => fail(e && e.code === "EPRIVATEADDR" ? new Error(e.message) : e));
    if (init.body) req.end(init.body); else req.end();
  });
}

export const guardedFetch = makeGuardedFetch();
