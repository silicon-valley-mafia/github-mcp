// Weekly admin-event history, pure core (worker/src/admin-events.js).
// Run: node --test worker/test/admin-events.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isoWeek, outboxAdd, planFlush, mergeFile, ack, parseWeek, weekList, validateEventsSettings, scrubEvent, REDACTED, OUTBOX_MAX, TEXT_MAX, PARSE_LIMIT, PARSE_LIMIT_MAX } from "../src/admin-events.js";

const ms = (iso) => Date.parse(iso);
const freeze = (v) => { if (v && typeof v === "object") { Object.freeze(v); Object.values(v).forEach(freeze); } return v; };
const fill = (events, opts) => events.reduce((o, e) => outboxAdd(o, e, opts), undefined);
const line = (at, text, seq) => JSON.stringify({ at, text, seq });

// A tiny fake of the repo: path -> text. `failAt` makes the n-th write fail (0-based).
function flushOnce(outbox, repo, { failAt = -1, loseAckAt = -1 } = {}) {
  const plan = planFlush(outbox, repo);
  let i = 0;
  for (const step of plan) {
    if (i === failAt) throw Object.assign(new Error("write failed"), { outbox });
    if (step.append.length) repo[step.path] = mergeFile(repo[step.path] || "", step.append);
    if (i === loseAckAt) throw Object.assign(new Error("ack lost"), { outbox });
    outbox = ack(outbox, step.ackSeqs);
    i += 1;
  }
  return outbox;
}

// ---------------------------------------------------------------- the module is pure

test("the module is pure: no fetch, no env, no clock, no imports", () => {
  const src = readFileSync(new URL("../src/admin-events.js", import.meta.url), "utf8");
  const code = src.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.ok(!/\bfetch\s*\(/.test(code), "no fetch");
  assert.ok(!/\benv\b/.test(code), "no env");
  assert.ok(!/Date\.now\s*\(/.test(code), "no Date.now");
  assert.ok(!/new Date\(\s*\)/.test(code), "no new Date() without a time");
  assert.ok(!/^\s*import\s/m.test(code), "no imports");
  assert.ok(!/Math\.random|crypto\./.test(code), "no randomness");
});

// ---------------------------------------------------------------- 1. isoWeek

test("isoWeek: the example of the design (Wednesday 2026-12-16 -> 2026-W51)", () => {
  assert.deepEqual(isoWeek(ms("2026-12-16T04:19:33.926Z")), { year: 2026, week: 51, key: "2026-W51", path: "events/2026/W51.jsonl" });
});

test("isoWeek: year boundary 2026-12-28 .. 2027-01-04 (2026 has 53 weeks)", () => {
  const want = {
    "2026-12-27": "2026-W52", // Sunday
    "2026-12-28": "2026-W53", // Monday
    "2026-12-29": "2026-W53",
    "2026-12-30": "2026-W53",
    "2026-12-31": "2026-W53",
    "2027-01-01": "2026-W53", // Friday: still the old ISO year
    "2027-01-02": "2026-W53",
    "2027-01-03": "2026-W53", // Sunday
    "2027-01-04": "2027-W01", // Monday
  };
  for (const [day, key] of Object.entries(want)) {
    assert.equal(isoWeek(ms(`${day}T00:00:00.000Z`)).key, key, `${day} start`);
    assert.equal(isoWeek(ms(`${day}T23:59:59.999Z`)).key, key, `${day} end`);
  }
  assert.deepEqual(isoWeek(ms("2027-01-01T12:00:00Z")), { year: 2026, week: 53, key: "2026-W53", path: "events/2026/W53.jsonl" });
  assert.deepEqual(isoWeek(ms("2027-01-04T00:00:00Z")), { year: 2027, week: 1, key: "2027-W01", path: "events/2027/W01.jsonl" });
});

test("isoWeek: the week changes exactly at Monday 00:00:00.000 UTC", () => {
  assert.equal(isoWeek(ms("2026-12-20T23:59:59.999Z")).key, "2026-W51");
  assert.equal(isoWeek(ms("2026-12-21T00:00:00.000Z")).key, "2026-W52");
  assert.equal(isoWeek(ms("2026-12-21T00:00:00.000Z") - 1).key, "2026-W51");
});

test("isoWeek: 2020-W53 and other known dates", () => {
  const want = {
    "2020-12-27": "2020-W52", "2020-12-28": "2020-W53", "2020-12-31": "2020-W53", "2021-01-01": "2020-W53", "2021-01-03": "2020-W53", "2021-01-04": "2021-W01",
    "2018-12-31": "2019-W01", // a Monday in December that belongs to the next ISO year
    "2019-12-29": "2019-W52", "2019-12-30": "2020-W01", "2020-01-01": "2020-W01",
    "2016-01-03": "2015-W53", "2016-01-04": "2016-W01",
    "2024-12-29": "2024-W52", "2024-12-30": "2025-W01", "2025-12-28": "2025-W52", "2025-12-29": "2026-W01",
    "2026-01-01": "2026-W01", "2026-01-04": "2026-W01", "2026-01-05": "2026-W02",
    "2000-01-01": "1999-W52", "2000-01-03": "2000-W01",
    "1970-01-01": "1970-W01", "1969-12-28": "1969-W52", "1969-12-29": "1970-W01",
    "2032-12-31": "2032-W53", "2033-01-02": "2032-W53", "2033-01-03": "2033-W01",
  };
  for (const [day, key] of Object.entries(want)) assert.equal(isoWeek(ms(`${day}T12:00:00Z`)).key, key, day);
});

test("isoWeek: agrees with an independent calculation for every day 1999-2040", () => {
  // Reference: week 1 is the week with January 4th; walk Mondays.
  const DAY = 86400000;
  const monday = (t) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ((d.getUTCDay() + 6) % 7) * DAY; };
  const ref = (t) => {
    const m = monday(t);
    let y = new Date(m).getUTCFullYear() + 1;
    while (monday(Date.UTC(y, 0, 4)) > m) y -= 1;
    return `${y}-W${String(Math.round((m - monday(Date.UTC(y, 0, 4))) / (7 * DAY)) + 1).padStart(2, "0")}`;
  };
  let n = 0;
  const long = new Set();
  for (let t = Date.UTC(1999, 0, 1); t < Date.UTC(2041, 0, 1); t += DAY) {
    const w = isoWeek(t + 12345678);
    assert.equal(w.key, ref(t), new Date(t).toISOString());
    assert.equal(w.path, `events/${w.year}/W${String(w.week).padStart(2, "0")}.jsonl`);
    assert.ok(w.week >= 1 && w.week <= 53);
    if (w.week === 53) long.add(w.year);
    n += 1;
  }
  assert.ok(n > 15000);
  assert.deepEqual([...long].sort(), [1998, 2004, 2009, 2015, 2020, 2026, 2032, 2037], "1999-01-01 is still in 1998-W53");
});

test("isoWeek: takes milliseconds, a Date or an ISO string; a bad time gives null", () => {
  const t = ms("2026-12-16T10:00:00Z");
  assert.deepEqual(isoWeek(new Date(t)), isoWeek(t));
  assert.deepEqual(isoWeek("2026-12-16T10:00:00Z"), isoWeek(t));
  assert.equal(isoWeek("2026-12-20T23:30:00-05:00").key, "2026-W52", "an offset is turned into UTC first");
  for (const bad of [NaN, Infinity, -Infinity, undefined, null, "", "yesterday", {}, [], true, 9e15, new Date(NaN)]) assert.equal(isoWeek(bad), null, String(bad));
});

// ---------------------------------------------------------------- 2. outboxAdd

test("outboxAdd: starts from nothing, seq goes 1, 2, 3 and the shape is {at, text, seq}", () => {
  let o = outboxAdd(undefined, { at: "2026-12-16T01:00:00.000Z", text: "login ok (passcode)" });
  assert.deepEqual(o, { seq: 1, items: [{ at: "2026-12-16T01:00:00.000Z", text: "login ok (passcode)", seq: 1 }], dropped: 0 });
  o = outboxAdd(o, { at: "2026-12-16T01:00:01.000Z", text: "b" });
  o = outboxAdd(o, { at: "2026-12-16T01:00:02.000Z", text: "c" });
  assert.deepEqual(o.items.map((e) => e.seq), [1, 2, 3]);
  assert.equal(o.seq, 3);
  for (const start of [null, {}, [], "x", 7]) assert.equal(outboxAdd(start, { at: 0, text: "a" }).items[0].seq, 1);
});

test("outboxAdd: takes the KV log shape {at, what}, a ms time, a Date, and opts.now as fallback", () => {
  const o = fill([
    { at: "2026-12-16T02:14:37.899Z", what: "connection 3fa9 set: tier=read-only" },
    { at: ms("2026-12-16T03:00:00Z"), text: "from ms" },
    { at: new Date(ms("2026-12-16T04:00:00Z")), text: "from Date" },
    { text: "no time of its own" },
    { at: "not a time", text: "bad time" },
    { at: "2026-12-16T05:00:00+01:00", text: "offset" },
  ], { now: ms("2026-12-16T06:00:00Z") });
  assert.deepEqual(o.items, [
    { at: "2026-12-16T02:14:37.899Z", text: "connection 3fa9 set: tier=read-only", seq: 1 },
    { at: "2026-12-16T03:00:00.000Z", text: "from ms", seq: 2 },
    { at: "2026-12-16T04:00:00.000Z", text: "from Date", seq: 3 },
    { at: "2026-12-16T06:00:00.000Z", text: "no time of its own", seq: 4 },
    { at: "2026-12-16T06:00:00.000Z", text: "bad time", seq: 5 },
    { at: "2026-12-16T04:00:00.000Z", text: "offset", seq: 6 },
  ]);
});

test("outboxAdd: does not change its arguments", () => {
  const before = freeze(fill([{ at: 1000, text: "a" }, { at: 2000, text: "b" }]));
  const ev = freeze({ at: 3000, text: "c" });
  const after = outboxAdd(before, ev, freeze({ max: 2 }));
  assert.equal(before.items.length, 2);
  assert.equal(before.seq, 2);
  assert.deepEqual(after.items.map((e) => e.text), ["b", "c"]);
  assert.notEqual(after.items, before.items);
});

test("outboxAdd: seq stays monotonic after acks, after drops and when the counter field is lost", () => {
  let o = fill([{ at: 1, text: "a" }, { at: 2, text: "b" }, { at: 3, text: "c" }]);
  o = ack(o, [1, 2, 3]);
  assert.deepEqual(o, { seq: 3, items: [], dropped: 0 });
  o = outboxAdd(o, { at: 4, text: "d" });
  assert.equal(o.items[0].seq, 4, "an emptied outbox does not start again at 1");
  const noCounter = { items: [{ at: "2026-01-01T00:00:00.000Z", text: "x", seq: 41 }] };
  assert.equal(outboxAdd(noCounter, { at: 5, text: "y" }).items[1].seq, 42, "falls back to the highest seq it holds");
  const stale = { seq: 3, items: [{ at: "2026-01-01T00:00:00.000Z", text: "x", seq: 9 }] };
  assert.equal(outboxAdd(stale, { at: 5, text: "y" }).seq, 10, "a counter behind the items is repaired");
  let seen = 0;
  let p;
  for (let i = 0; i < 500; i += 1) {
    p = outboxAdd(p, { at: i, text: String(i) }, { max: 7 });
    if (i % 3 === 0) p = ack(p, [p.items[0].seq]);
    const top = p.items.length ? p.items[p.items.length - 1].seq : p.seq;
    assert.ok(top > seen);
    seen = top;
  }
  assert.equal(p.seq, 500);
});

test("outboxAdd: over max keeps the newest and counts `dropped`; never throws", () => {
  let o;
  for (let i = 1; i <= 12; i += 1) o = outboxAdd(o, { at: i * 1000, text: `e${i}` }, { max: 5 });
  assert.equal(o.items.length, 5);
  assert.deepEqual(o.items.map((e) => e.seq), [8, 9, 10, 11, 12]);
  assert.equal(o.dropped, 7);
  assert.equal(o.seq, 12);
  o = outboxAdd(o, { at: 13000, text: "e13" }, { max: 5 });
  assert.equal(o.dropped, 8, "the count adds up over calls");
  o = outboxAdd(o, { at: 14000, text: "e14" }, { max: 2 });
  assert.deepEqual(o.items.map((e) => e.seq), [13, 14], "a smaller max later trims further");
  assert.equal(o.dropped, 12);
});

test("outboxAdd: the default max is 500", () => {
  assert.equal(OUTBOX_MAX, 500);
  let o;
  for (let i = 1; i <= 503; i += 1) o = outboxAdd(o, { at: i, text: "x" });
  assert.equal(o.items.length, 500);
  assert.equal(o.dropped, 3);
  assert.equal(o.items[0].seq, 4);
  assert.equal(o.items[499].seq, 503);
  for (const max of [0, -1, 1.5, "9", null, NaN]) assert.equal(outboxAdd(o, { at: 1, text: "x" }, { max }).items.length, 500, `max ${max} falls back to the default`);
  let big;
  for (let i = 1; i <= 2001; i += 1) big = outboxAdd(big, { at: i, text: "x" }, { max: 2000 });
  assert.equal(big.items.length, 2000, "a bigger max can still be asked for");
  assert.equal(big.dropped, 1);
});

// ---------------------------------------------------------------- scrubEvent

const R = REDACTED;
const SHA40 = "16ab84ee8566fbd89042ee03bce8677a1afcbfec";
const PEM = (label) => `-----BEGIN ${label}-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\nq8n4/abc+DEF==\n-----END ${label}-----`;

test("scrubEvent: GitHub tokens of every prefix are redacted", () => {
  assert.equal(R, "[redacted]");
  const body = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  for (const p of ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"]) {
    assert.equal(scrubEvent(`extra token: added ${p}${body} for me`), `extra token: added ${R} for me`, p);
    assert.equal(scrubEvent(`${p}${body}`), R);
    assert.equal(scrubEvent(`(${p}${body}),"${p}${body}"`), `(${R}),"${R}"`);
  }
  const fine = "github_pat_11ABCDEFG0aBcDeFgHiJkL_mNoPqRsTuVwXyZ0123456789abcdefghijklmnopqrstuvwxyzABCDEFGH";
  assert.equal(scrubEvent(`saved ${fine}.`), `saved ${R}.`);
  assert.equal(scrubEvent(`two: ghp_${body} and ${fine}`), `two: ${R} and ${R}`);
  assert.ok(!scrubEvent(`x ghs_${body}_more_${body} y`).includes(body), "a longer token goes as a whole");
});

test("scrubEvent: private-key blocks are redacted, also several and unfinished ones", () => {
  for (const label of ["RSA PRIVATE KEY", "PRIVATE KEY", "EC PRIVATE KEY", "OPENSSH PRIVATE KEY", "ENCRYPTED PRIVATE KEY"]) {
    const out = scrubEvent(`App "x": key ${PEM(label)} stored`);
    assert.equal(out, `App "x": key ${R} stored`, label);
  }
  assert.equal(scrubEvent(`${PEM("RSA PRIVATE KEY")} and ${PEM("PRIVATE KEY")} end`), `${R} and ${R} end`);
  const cut = "key: -----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
  assert.equal(scrubEvent(cut), `key: ${R}`, "a block without its end line is redacted to the end of the text");
  assert.equal(scrubEvent(PEM("RSA PRIVATE KEY").replace(/\n/g, "\\n")), R, "a key pasted with \\n in it");
  const pub = "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkq\n-----END PUBLIC KEY-----";
  assert.equal(scrubEvent(pub), pub, "a public key is not a secret");
});

test("scrubEvent: Bearer xxx", () => {
  assert.equal(scrubEvent("authorization: Bearer abc.def-ghi_jkl~mno+pqr/stu== next"), `authorization: Bearer ${R} next`);
  assert.equal(scrubEvent("bearer eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxMjMifQ.sig"), `bearer ${R}`);
  assert.equal(scrubEvent("BEARER   x1"), `BEARER ${R}`);
  assert.equal(scrubEvent("the bearer of the news"), `the bearer ${R} the news`, "over-redacting plain words is accepted; a leak is not");
  assert.equal(scrubEvent("Bearer"), "Bearer");
  assert.equal(scrubEvent("forebearer tokens"), "forebearer tokens");
});

test("scrubEvent: password= passcode= secret= token= up to white space", () => {
  assert.equal(scrubEvent("login with password=hunter2 ok"), `login with password=${R} ok`);
  assert.equal(scrubEvent("passcode=123456"), `passcode=${R}`);
  assert.equal(scrubEvent("secret=s3cr3t;x,y&z rest"), `secret=${R} rest`, "everything up to the next white space");
  assert.equal(scrubEvent("token=abc\nnext line"), `token=${R}\nnext line`);
  assert.equal(scrubEvent("PASSWORD=x Token=y SECRET=z PassCode=q"), `PASSWORD=${R} Token=${R} SECRET=${R} PassCode=${R}`);
  assert.equal(scrubEvent("client_secret=abc access_token=def MCP_GH_PAT_TOKEN=ghi admin.master-password=jkl"), `client_secret=${R} access_token=${R} MCP_GH_PAT_TOKEN=${R} admin.master-password=${R}`, "also at the end of a longer name");
  assert.equal(scrubEvent("https://x.example/cb?code=1&token=abc123&state=9 done"), `https://x.example/cb?code=1&token=${R} done`);
  assert.equal(scrubEvent('password="two words" and secret=\'a b\' end'), `password=${R} and secret=${R} end`, "a quoted value goes as a whole");
  assert.equal(scrubEvent("settings applied (page): ADMIN_SECRET=abc MCP_LISTED=core"), `settings applied (page): ADMIN_SECRET=${R} MCP_LISTED=core`);
});

test("scrubEvent: no false positives on real event texts and commit ids", () => {
  const keep = [
    `restored from commit:${SHA40}: profiles, tokens`,
    `snapshot ${SHA40} (40 hex stays readable)`,
    `${SHA40}`,
    `two commits ${SHA40} ${SHA40.split("").reverse().join("")}`,
    "sha256 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    "connection 3fa9c2d1e0b74c55 set: tier=read-only, sign-in idle limit 30 d",
    "extra token: \"reserve\" prefers this",
    "extra token: client secret set",
    "login ok (passcode + master password)",
    "enabled by workflow (new passcode; earlier sessions ended; login mode: both)",
    "login mode: both (WEAKENED from both: one of passcode / master password now logs in)",
    "App commands (full_app) ON for the server, App 123456",
    "settings applied (page): MCP_ALLOWED_ORIGINS=[set] MCP_LISTED=core",
    "preset \"TDrive project\" saved: read-write, repos me/TDrive me/TDrive-docs",
    "internal actions use: auto",
    "token = spaced out, password : colon, secret- dash",
    "ghp_short gho_ ghs_abc github_pat_x",
    "the path a/ghp_file.txt and highp_resolution_images_are_fine_here_too",
    "base64 blob QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5eg== stays",
    "日本語 😀 ünïcödé \u2028 text",
    "",
  ];
  for (const t of keep) assert.equal(scrubEvent(t), t, t);
});

test("scrubEvent: scrubbing twice changes nothing more; mixed text; not text; never throws", () => {
  const dirty = `a ghp_${"x".repeat(36)} b Bearer abc.def c password=p token=ghs_${"y".repeat(36)} d ${PEM("RSA PRIVATE KEY")} e commit ${SHA40}`;
  const once = scrubEvent(dirty);
  assert.equal(once, `a ${R} b Bearer ${R} c password=${R} token=${R} d ${R} e commit ${SHA40}`);
  assert.equal(scrubEvent(once), once);
  assert.equal(scrubEvent(scrubEvent(once)), once);
  assert.equal(scrubEvent(undefined), "");
  assert.equal(scrubEvent(null), "");
  assert.equal(scrubEvent(42), "42");
  assert.equal(scrubEvent({ toString() { return "token=abc"; } }), `token=${R}`);
  assert.equal(scrubEvent({ toString() { throw new Error("boom"); } }), "");
  assert.doesNotThrow(() => scrubEvent(Symbol("x")));
  const big = "password=".repeat(20000) + "x ".repeat(20000) + "-----BEGIN PRIVATE KEY-----".repeat(200);
  assert.doesNotThrow(() => scrubEvent(big));
  assert.ok(!/BEGIN PRIVATE KEY/.test(scrubEvent(big)));
});

test("outboxAdd scrubs the text itself, before it cuts, so nothing unsafe reaches a file", () => {
  const key = PEM("RSA PRIVATE KEY") + "A".repeat(3000);
  const o = fill([
    { at: 1000, text: `extra token: ghp_${"z".repeat(36)} added` },
    { at: 2000, what: "login password=hunter2 refused" },
    { at: 3000, text: `${"a".repeat(1990)} ${PEM("RSA PRIVATE KEY")}` },
    { at: 4000, text: `restored from commit:${SHA40}` },
    { at: 5000, text: key },
  ]);
  assert.equal(o.items[0].text, `extra token: ${R} added`);
  assert.equal(o.items[1].text, `login password=${R} refused`);
  assert.equal(o.items[2].text, `${"a".repeat(1990)} ${R}`.slice(0, 2000), "the key that would have been cut in half is gone as a whole");
  assert.equal(o.items[3].text, `restored from commit:${SHA40}`);
  const all = planFlush(o, {}).flatMap((p) => p.append).join("\n");
  for (const leak of ["ghp_", "hunter2", "BEGIN RSA", "MIIEvQ"]) assert.ok(!all.includes(leak), leak);
  assert.ok(all.includes(SHA40));
});

test("outboxAdd: bad input never throws", () => {
  const bad = [undefined, null, 5, "text", [], {}, { at: "nope" }, { at: NaN, text: "x" }, { at: {}, text: "x" }, { text: { toString() { throw new Error("boom"); } } }];
  let o;
  for (const e of bad) assert.doesNotThrow(() => { o = outboxAdd(o, e); });
  assert.equal(o.items.length, 0, "an event with no usable time is not added");
  assert.equal(o.rejected, bad.length);
  assert.equal(o.seq, 0, "a rejected event uses no seq");
  assert.doesNotThrow(() => outboxAdd(o, { at: 1, text: "x" }, null));
  assert.doesNotThrow(() => outboxAdd({ items: [null, 4, { seq: "1" }, { seq: -1 }, { seq: 1.5 }], seq: "7", dropped: "many" }, { at: 1, text: "x" }));
  const cleaned = outboxAdd({ items: [null, 4, { seq: "1" }, { at: "2026-01-01T00:00:00.000Z", text: "ok", seq: 2 }], seq: "7", dropped: "many" }, { at: 1, text: "x" });
  assert.deepEqual(cleaned.items.map((e) => e.seq), [2, 3]);
  assert.equal(cleaned.dropped, 0);
  const odd = outboxAdd(undefined, { at: 1, text: { toString() { throw new Error("boom"); } } });
  assert.equal(odd.items[0].text, "");
  assert.equal(outboxAdd(undefined, { at: 1, text: 42 }).items[0].text, "42");
  assert.equal(outboxAdd(undefined, { at: 1 }).items[0].text, "");
  assert.equal(ack(o, []).rejected, bad.length, "the rejected count survives an ack");
});

test("outboxAdd: a very long text is cut at 2000 characters without splitting an emoji", () => {
  assert.equal(TEXT_MAX, 2000);
  assert.equal(outboxAdd(undefined, { at: 1, text: "a".repeat(5000) }).items[0].text.length, 2000);
  const t = outboxAdd(undefined, { at: 1, text: "a".repeat(1999) + "😀 tail" }).items[0].text;
  assert.equal(t, "a".repeat(1999), "the half emoji is left out");
  assert.equal(outboxAdd(undefined, { at: 1, text: "a".repeat(1998) + "😀 tail" }).items[0].text, "a".repeat(1998) + "😀");
  assert.equal(outboxAdd(undefined, { at: 1, text: "abcdef" }, { textMax: 3 }).items[0].text, "abc");
});

// ---------------------------------------------------------------- 3. planFlush

test("planFlush: an empty outbox gives an empty plan", () => {
  for (const o of [undefined, null, {}, { items: [] }, [], "x"]) assert.deepEqual(planFlush(o, {}), []);
  assert.deepEqual(planFlush(undefined, undefined), []);
});

test("planFlush: one line per event, exactly {at, text, seq}, grouped per ISO week, oldest week first", () => {
  const o = fill([
    { at: "2027-01-04T00:00:00.000Z", text: "first of 2027-W01" },
    { at: "2026-12-16T02:00:00.000Z", text: "w51 a" },
    { at: "2027-01-01T09:00:00.000Z", text: "new year, old week" },
    { at: "2026-12-16T03:00:00.000Z", text: "w51 b" },
    { at: "2026-12-20T23:59:59.999Z", text: "sunday, last ms" },
    { at: "2026-12-21T00:00:00.000Z", text: "monday, first ms" },
  ]);
  const plan = planFlush(o, {});
  assert.deepEqual(plan.map((p) => p.path), ["events/2026/W51.jsonl", "events/2026/W52.jsonl", "events/2026/W53.jsonl", "events/2027/W01.jsonl"]);
  assert.deepEqual(plan[0].append, [
    '{"at":"2026-12-16T02:00:00.000Z","text":"w51 a","seq":2}',
    '{"at":"2026-12-16T03:00:00.000Z","text":"w51 b","seq":4}',
    '{"at":"2026-12-20T23:59:59.999Z","text":"sunday, last ms","seq":5}',
  ]);
  assert.deepEqual(plan[0].ackSeqs, [2, 4, 5]);
  assert.deepEqual(plan[1], { path: "events/2026/W52.jsonl", append: ['{"at":"2026-12-21T00:00:00.000Z","text":"monday, first ms","seq":6}'], ackSeqs: [6] });
  assert.deepEqual(plan[2].ackSeqs, [3]);
  assert.deepEqual(plan[3].ackSeqs, [1]);
  for (const p of plan) for (const l of p.append) {
    assert.ok(!l.includes("\n"));
    assert.deepEqual(Object.keys(JSON.parse(l)), ["at", "text", "seq"]);
  }
  assert.deepEqual(plan.flatMap((p) => p.ackSeqs).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6], "every event is in exactly one step");
});

test("planFlush: the week is the event's own time, not the flush time", () => {
  const o = fill([{ at: "2026-12-20T23:59:00.000Z", text: "sunday night" }]);
  assert.equal(planFlush(o, {})[0].path, "events/2026/W51.jsonl");
});

test("planFlush: stable - the same input gives the same plan, whatever the item order", () => {
  const o = fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }, { at: "2026-12-23T02:00:00.000Z", text: "b" }, { at: "2026-12-16T05:00:00.000Z", text: "c" }, { at: "2026-12-09T05:00:00.000Z", text: "d" }]);
  const a = planFlush(o, {});
  assert.deepEqual(planFlush(o, {}), a);
  assert.deepEqual(planFlush({ ...o, items: [...o.items].reverse() }, {}), a);
  assert.deepEqual(planFlush({ ...o, items: [o.items[2], o.items[0], o.items[3], o.items[1]] }, new Map()), a);
  for (const p of a) assert.deepEqual(p.ackSeqs, [...p.ackSeqs].sort((x, y) => x - y), "seq order inside a week");
});

test("planFlush: does not change the outbox or the files map", () => {
  const o = freeze(fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }, { at: "2026-12-09T02:00:00.000Z", text: "b" }]));
  const files = freeze({ "events/2026/W51.jsonl": "" });
  assert.equal(planFlush(o, files).length, 2);
  assert.deepEqual(o.items.map((e) => e.seq), [1, 2]);
});

test("planFlush: lines already in the file are not appended again but are still acked", () => {
  const o = fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }, { at: "2026-12-16T03:00:00.000Z", text: "b" }, { at: "2026-12-16T04:00:00.000Z", text: "c" }]);
  const file = `${line("2026-12-16T02:00:00.000Z", "a", 1)}\n${line("2026-12-16T03:00:00.000Z", "b", 2)}\n`;
  const plan = planFlush(o, { "events/2026/W51.jsonl": file });
  assert.deepEqual(plan, [{ path: "events/2026/W51.jsonl", append: [line("2026-12-16T04:00:00.000Z", "c", 3)], ackSeqs: [1, 2, 3] }]);
  const all = planFlush(o, { "events/2026/W51.jsonl": file + line("2026-12-16T04:00:00.000Z", "c", 3) });
  assert.deepEqual(all, [{ path: "events/2026/W51.jsonl", append: [], ackSeqs: [1, 2, 3] }], "nothing to write, everything to ack (file without a last newline)");
  assert.deepEqual(planFlush(o, new Map([["events/2026/W51.jsonl", file]])), plan, "a Map works like an object");
});

test("planFlush: dedupe is by seq AND at - a counter that started again does not hide new events", () => {
  const file = `${line("2026-12-14T08:00:00.000Z", "old epoch, seq 1", 1)}\n${line("2026-12-14T09:00:00.000Z", "old epoch, seq 2", 2)}\n`;
  const o = fill([{ at: "2026-12-16T02:00:00.000Z", text: "new epoch, seq 1" }, { at: "2026-12-14T09:00:00.000Z", text: "same seq and at as the file" }]);
  const plan = planFlush(o, { "events/2026/W51.jsonl": file });
  assert.deepEqual(plan[0].append, [line("2026-12-16T02:00:00.000Z", "new epoch, seq 1", 1)]);
  assert.deepEqual(plan[0].ackSeqs, [1, 2]);
});

test("planFlush: dedupe ignores how the file writes the same time, CRLF, bad lines and other files", () => {
  const o = fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }, { at: "2026-12-16T03:00:00.000Z", text: "b" }]);
  const file = [
    "not json at all",
    '{"at":"2026-12-16T02:00:00Z","text":"a","seq":1}\r',
    '{"seq":2}',
    "",
    '{"at":"2026-12-16T03:00:00.000Z","text":"b","seq":"2"}',
    "[1,2,3]",
    '{"at":"2026-12-16T03:00:00.000Z","text":"b","seq":2',
  ].join("\n");
  const plan = planFlush(o, { "events/2026/W51.jsonl": file, "events/2026/W50.jsonl": line("2026-12-16T03:00:00.000Z", "b", 2) + "\n" });
  assert.deepEqual(plan[0].append, [line("2026-12-16T03:00:00.000Z", "b", 2)], "seq 1 is there (other spelling of the time, CRLF); seq 2 only in broken lines and in another week's file");
  for (const junk of [null, undefined, 5, {}, ["x"]]) assert.equal(planFlush(o, { "events/2026/W51.jsonl": junk })[0].append.length, 2, "a file value that is not text counts as no file");
  assert.equal(planFlush(o, "nonsense")[0].append.length, 2);
  assert.equal(planFlush(o, { __proto__: { "events/2026/W51.jsonl": file } })[0].append.length, 2, "only own entries of the map count");
});

test("planFlush: a doubled outbox item is written once; items without a valid time are left alone", () => {
  const item = { at: "2026-12-16T02:00:00.000Z", text: "a", seq: 1 };
  const plan = planFlush({ seq: 3, items: [item, { ...item }, { at: "garbage", text: "x", seq: 2 }, { text: "no at", seq: 3 }, null, { at: item.at, text: "no seq" }] }, {});
  assert.deepEqual(plan, [{ path: "events/2026/W51.jsonl", append: [line(item.at, "a", 1)], ackSeqs: [1] }]);
});

test("planFlush + mergeFile + ack: a normal flush empties the outbox and a second flush does nothing", () => {
  const repo = {};
  let o = fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }, { at: "2026-12-23T02:00:00.000Z", text: "b" }, { at: "2026-12-16T05:00:00.000Z", text: "c" }]);
  o = flushOnce(o, repo);
  assert.deepEqual(o, { seq: 3, items: [], dropped: 0 });
  assert.equal(repo["events/2026/W51.jsonl"], `${line("2026-12-16T02:00:00.000Z", "a", 1)}\n${line("2026-12-16T05:00:00.000Z", "c", 3)}\n`);
  assert.equal(repo["events/2026/W52.jsonl"], `${line("2026-12-23T02:00:00.000Z", "b", 2)}\n`);
  const snapshot = JSON.stringify(repo);
  assert.deepEqual(planFlush(o, repo), []);
  o = flushOnce(o, repo);
  assert.equal(JSON.stringify(repo), snapshot);
});

test("retry after a partial flush never duplicates (write of the 2nd week fails)", () => {
  const repo = {};
  const events = [];
  for (let i = 0; i < 30; i += 1) events.push({ at: new Date(ms("2026-12-10T00:00:00Z") + i * 12 * 3600000).toISOString(), text: `event ${i}` });
  let o = fill(events);
  const weeks = planFlush(o, repo).length;
  assert.ok(weeks >= 3);
  assert.throws(() => flushOnce(o, repo, { failAt: 1 }), /write failed/);
  assert.equal(Object.keys(repo).length, 1, "only the first week was written");
  // The caller never saved the acked outbox (the request died): retry with the FULL outbox.
  o = flushOnce(o, repo);
  assert.equal(o.items.length, 0);
  const lines = Object.values(repo).flatMap((t) => t.split("\n").filter(Boolean));
  assert.equal(lines.length, 30);
  assert.equal(new Set(lines).size, 30, "no line twice");
  assert.deepEqual(lines.map((l) => JSON.parse(l).seq).sort((a, b) => a - b), events.map((_, i) => i + 1));
  assert.equal(Object.keys(repo).length, weeks);
});

test("retry after a write that worked but whose ack was lost never duplicates, at every step", () => {
  const events = [];
  for (let i = 0; i < 40; i += 1) events.push({ at: new Date(ms("2026-12-01T00:00:00Z") + i * 17 * 3600000).toISOString(), text: `event ${i} ✓` });
  const steps = planFlush(fill(events), {}).length;
  assert.ok(steps >= 4);
  for (let k = 0; k < steps; k += 1) {
    const repo = {};
    let o = fill(events);
    assert.throws(() => flushOnce(o, repo, { loseAckAt: k }), /ack lost/);
    assert.equal(Object.keys(repo).length, k + 1);
    // more events arrive before the retry
    o = outboxAdd(o, { at: "2026-12-30T10:00:00.000Z", text: "late 1" });
    o = outboxAdd(o, { at: "2026-12-02T10:00:00.000Z", text: "late 2, into an already written week" });
    assert.throws(() => flushOnce(o, repo, { failAt: 0 }), /write failed/);
    o = flushOnce(o, repo);
    o = flushOnce(o, repo); // and once more for good measure
    assert.equal(o.items.length, 0);
    const lines = Object.values(repo).flatMap((t) => t.split("\n").filter(Boolean));
    assert.equal(lines.length, 42, `step ${k}`);
    assert.equal(new Set(lines.map((l) => { const e = JSON.parse(l); return `${e.seq}|${e.at}`; })).size, 42, `step ${k}: no event twice`);
    for (const [path, text] of Object.entries(repo)) {
      assert.ok(text.endsWith("\n"));
      for (const l of text.split("\n").filter(Boolean)) assert.equal(isoWeek(JSON.parse(l).at).path, path, "every line is in its own week file");
    }
  }
});

test("retry with a stale copy of the outbox (acks not saved) plus a partly written file", () => {
  const repo = {};
  const full = fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }, { at: "2026-12-16T03:00:00.000Z", text: "b" }]);
  flushOnce(full, repo); // written, but `full` is what KV still holds
  const more = outboxAdd(full, { at: "2026-12-16T04:00:00.000Z", text: "c" });
  const plan = planFlush(more, repo);
  assert.deepEqual(plan[0].append, [line("2026-12-16T04:00:00.000Z", "c", 3)]);
  assert.deepEqual(plan[0].ackSeqs, [1, 2, 3]);
  const done = flushOnce(more, repo);
  assert.equal(done.items.length, 0);
  assert.equal(repo["events/2026/W51.jsonl"].split("\n").filter(Boolean).length, 3);
});

// ---------------------------------------------------------------- 4. mergeFile

test("mergeFile: new file, appended file, and a file without a last newline", () => {
  assert.equal(mergeFile("", ["a", "b"]), "a\nb\n");
  assert.equal(mergeFile(undefined, ["a"]), "a\n");
  assert.equal(mergeFile(null, ["a"]), "a\n");
  assert.equal(mergeFile("x\n", ["a", "b"]), "x\na\nb\n");
  assert.equal(mergeFile("x", ["a"]), "x\na\n", "a missing last newline is added before the new lines");
  assert.equal(mergeFile("x\n\n", ["a"]), "x\n\na\n", "old bytes are kept as they are, also an empty line");
  assert.equal(mergeFile("x\r\ny\r\n", ["a"]), "x\r\ny\r\na\n", "old CRLF is not rewritten");
  assert.equal(mergeFile("\ufeffx\n", ["a"]), "\ufeffx\na\n", "a BOM is kept");
});

test("mergeFile: with nothing to add the old text comes back untouched", () => {
  for (const old of ["", "x", "x\n", "broken {\n\n"]) {
    assert.equal(mergeFile(old, []), old);
    assert.equal(mergeFile(old, undefined), old);
    assert.equal(mergeFile(old, [null, "", 5, {}]), old);
  }
  assert.equal(mergeFile("x\n", ["a", "has\nnewline", "b", "cr\r"]), "x\na\nb\n", "a line with a line break in it is refused");
  const lines = Object.freeze(["a"]);
  assert.equal(mergeFile("x\n", lines), "x\na\n");
});

test("mergeFile: a file over 1 MB keeps its old bytes exactly", () => {
  const old = [];
  for (let i = 1; i <= 9000; i += 1) old.push(line(new Date(ms("2026-12-14T00:00:00Z") + i * 60000).toISOString(), `connection ${String(i).padStart(16, "0")} set: tier=read-write, repos me/TDrive me/TDrive-docs — ünïcödé ✓`, i));
  const oldText = old.join("\n") + "\n";
  const oldBytes = Buffer.from(oldText, "utf8");
  assert.ok(oldBytes.length > 1024 * 1024, `the test file is ${oldBytes.length} bytes`);
  let o = { seq: 9000, items: [], dropped: 0 };
  for (let i = 0; i < 50; i += 1) o = outboxAdd(o, { at: new Date(ms("2026-12-20T12:00:00Z") + i * 1000).toISOString(), text: `new ${i}` });
  // a retry: the first 20 are already there
  const first = planFlush({ ...o, items: o.items.slice(0, 20) }, { "events/2026/W51.jsonl": oldText });
  const half = mergeFile(oldText, first[0].append);
  const plan = planFlush(o, { "events/2026/W51.jsonl": half });
  assert.equal(plan.length, 1);
  assert.equal(plan[0].append.length, 30);
  assert.equal(plan[0].ackSeqs.length, 50);
  const merged = mergeFile(half, plan[0].append);
  const bytes = Buffer.from(merged, "utf8");
  assert.ok(bytes.subarray(0, oldBytes.length).equals(oldBytes), "the old part is the same, byte for byte");
  assert.equal(merged.slice(oldText.length), o.items.map((e) => line(e.at, e.text, e.seq) + "\n").join(""));
  const view = parseWeek(merged, { limit: 3 });
  assert.equal(view.total, 9050);
  assert.equal(view.bad, 0);
  assert.deepEqual(view.events.map((e) => e.seq), [9050, 9049, 9048]);
  assert.deepEqual(planFlush(o, { "events/2026/W51.jsonl": merged })[0].append, [], "and a further retry adds nothing");
});

// ---------------------------------------------------------------- unicode

test("unicode text survives outbox -> line -> file bytes -> display", () => {
  const texts = [
    "preset \"TDrive – projekt\" saved: read-write",
    "日本語のイベント / 中文 / 한국어",
    "emoji 😀👩‍👩‍👧‍👦🏳️‍🌈 and combining e\u0301",
    "right-to-left: مرحبا بالعالم שלום",
    "quotes \" ' ` backslash \\ slash / <script>alert(1)</script>",
    "line\nbreak\r\nand\ttab and NUL \u0000 and U+2028 \u2028 U+2029 \u2029",
    "lone surrogate \ud83d end",
    "",
  ];
  const o = fill(texts.map((text, i) => ({ at: ms("2026-12-16T00:00:00Z") + i * 1000, text })));
  const plan = planFlush(o, {});
  assert.equal(plan.length, 1);
  for (const l of plan[0].append) assert.ok(!/[\n\r]/.test(l), "a line break in the text never breaks the line");
  const bytes = Buffer.from(mergeFile("", plan[0].append), "utf8"); // what goes to the repo
  const back = parseWeek(bytes.toString("utf8"), { limit: 50 });
  assert.equal(back.bad, 0);
  assert.deepEqual(back.events.map((e) => e.text).reverse(), texts);
  assert.deepEqual(planFlush(o, { [plan[0].path]: bytes.toString("utf8") })[0].append, [], "and it dedupes after the round trip");
});

// ---------------------------------------------------------------- 5. ack

test("ack: removes exactly the given seqs and keeps counter and dropped", () => {
  const o = freeze({ ...fill([{ at: 1, text: "a" }, { at: 2, text: "b" }, { at: 3, text: "c" }, { at: 4, text: "d" }]), dropped: 6 });
  const a = ack(o, [2, 4, 99]);
  assert.deepEqual(a.items.map((e) => e.seq), [1, 3]);
  assert.equal(a.seq, 4);
  assert.equal(a.dropped, 6);
  assert.equal(o.items.length, 4, "the input is not changed");
  assert.deepEqual(ack(o, new Set([1])).items.map((e) => e.seq), [2, 3, 4], "a Set works too");
  assert.deepEqual(ack(o, [1, 2, 3, 4]).items, []);
  assert.deepEqual(ack(a, [2, 4]).items.map((e) => e.seq), [1, 3], "acking twice changes nothing");
});

test("ack: bad input never throws and removes nothing", () => {
  const o = fill([{ at: 1, text: "a" }, { at: 2, text: "b" }]);
  for (const bad of [undefined, null, "1", 1, {}, ["1"], [null], [1.5], [NaN]]) assert.equal(ack(o, bad).items.length, 2, JSON.stringify(bad));
  for (const bad of [undefined, null, 3, "x", []]) assert.deepEqual(ack(bad, [1]), { seq: 0, items: [], dropped: 0 });
});

// ---------------------------------------------------------------- 6. parseWeek

const WEEK = [
  line("2026-12-14T08:00:00.000Z", "one", 1),
  line("2026-12-14T09:00:00.000Z", "two", 2),
  line("2026-12-15T09:00:00.000Z", "three", 3),
  line("2026-12-16T09:00:00.000Z", "four", 4),
  line("2026-12-16T09:00:00.000Z", "five (same ms as four)", 5),
  line("2026-12-17T09:00:00.000Z", "six", 6),
].join("\n") + "\n";

test("parseWeek: newest first, with total, bad, more and next", () => {
  const r = parseWeek(WEEK);
  assert.deepEqual(r.events.map((e) => e.seq), [6, 5, 4, 3, 2, 1]);
  assert.deepEqual(r.events[0], { at: "2026-12-17T09:00:00.000Z", text: "six", seq: 6 });
  assert.deepEqual({ total: r.total, bad: r.bad, more: r.more, next: r.next }, { total: 6, bad: 0, more: false, next: null });
  assert.equal(PARSE_LIMIT, 100);
});

test("parseWeek: empty or missing text", () => {
  for (const t of ["", "\n", "\n\n  \n", undefined, null, 5, {}]) assert.deepEqual(parseWeek(t), { events: [], total: 0, bad: 0, more: false, next: null });
  assert.doesNotThrow(() => parseWeek(WEEK, null));
});

test("parseWeek: limit and paging with `before` reach every event exactly once", () => {
  const p1 = parseWeek(WEEK, { limit: 2 });
  assert.deepEqual(p1.events.map((e) => e.seq), [6, 5]);
  assert.equal(p1.more, true);
  assert.equal(p1.next, "2026-12-16T09:00:00.000Z|5");
  const p2 = parseWeek(WEEK, { limit: 2, before: p1.next });
  assert.deepEqual(p2.events.map((e) => e.seq), [4, 3], "the event with the same ms but a lower seq is not lost");
  const p3 = parseWeek(WEEK, { limit: 2, before: p2.next });
  assert.deepEqual(p3.events.map((e) => e.seq), [2, 1]);
  assert.equal(p3.more, false);
  assert.equal(p3.next, null);
  assert.equal(p3.total, 6, "total is the whole file on every page");
  for (const size of [1, 3, 4, 5, 6, 7]) {
    const got = [];
    let before;
    for (let guard = 0; guard < 20; guard += 1) {
      const p = parseWeek(WEEK, { limit: size, before });
      got.push(...p.events.map((e) => e.seq));
      if (!p.more) break;
      before = p.next;
    }
    assert.deepEqual(got, [6, 5, 4, 3, 2, 1], `page size ${size}`);
  }
});

test("parseWeek: `before` as a plain time or as a seq number; a bad `before` is ignored", () => {
  assert.deepEqual(parseWeek(WEEK, { before: "2026-12-16T09:00:00.000Z" }).events.map((e) => e.seq), [3, 2, 1]);
  assert.deepEqual(parseWeek(WEEK, { before: "2026-12-16T09:00:00.001Z" }).events.map((e) => e.seq), [5, 4, 3, 2, 1]);
  assert.deepEqual(parseWeek(WEEK, { before: 4 }).events.map((e) => e.seq), [3, 2, 1]);
  assert.deepEqual(parseWeek(WEEK, { before: 1 }).events, []);
  assert.deepEqual(parseWeek(WEEK, { before: "2000-01-01T00:00:00Z" }).events, []);
  for (const bad of ["", "rubbish", "rubbish|3", null, undefined, {}, NaN, []]) assert.equal(parseWeek(WEEK, { before: bad }).events.length, 6, JSON.stringify(bad));
});

test("parseWeek: limit is clamped", () => {
  assert.equal(parseWeek(WEEK, { limit: 0 }).events.length, 1);
  assert.equal(parseWeek(WEEK, { limit: -5 }).events.length, 1);
  assert.equal(parseWeek(WEEK, { limit: 2.9 }).events.length, 2);
  assert.equal(parseWeek(WEEK, { limit: "3" }).events.length, 6, "not a number: the default");
  assert.equal(parseWeek(WEEK, { limit: NaN }).events.length, 6);
  assert.equal(parseWeek(WEEK, { limit: Infinity }).events.length, 6);
  const big = [];
  for (let i = 1; i <= PARSE_LIMIT_MAX + 10; i += 1) big.push(line(new Date(ms("2026-12-14T00:00:00Z") + i * 1000).toISOString(), "x", i));
  const r = parseWeek(big.join("\n"), { limit: 1e9 });
  assert.equal(r.events.length, PARSE_LIMIT_MAX);
  assert.equal(r.more, true);
  assert.equal(parseWeek(big.join("\n")).events.length, 100);
});

test("parseWeek: bad lines are skipped and counted", () => {
  const text = [
    line("2026-12-14T08:00:00.000Z", "good 1", 1),
    "this is not json",
    '{"at":"2026-12-14T09:00:00.000Z","text":"cut off in the mid',
    "",
    "   ",
    "null",
    "42",
    '"just a string"',
    "[1,2]",
    "{}",
    '{"at":"2026-12-14T09:00:00.000Z","text":"no seq"}',
    '{"at":"2026-12-14T09:00:00.000Z","text":"seq is text","seq":"7"}',
    '{"at":"2026-12-14T09:00:00.000Z","text":"seq is negative","seq":-1}',
    '{"at":"2026-12-14T09:00:00.000Z","text":"seq is a fraction","seq":1.5}',
    '{"at":"last tuesday","text":"bad time","seq":8}',
    '{"at":1765700000000,"text":"time is a number","seq":9}',
    '{"at":"2026-12-14T09:00:00.000Z","seq":10}',
    '{"at":"2026-12-14T09:00:00.000Z","text":{"a":1},"seq":11}',
    line("2026-12-14T10:00:00.000Z", "good 2", 2) + "\r",
    '{"v":1,"seq":3,"ep":"9f3c1a2b","at":"2026-12-14T11:00:00.000Z","text":"good 3, with more fields","source":"page"}',
    '{"at":"2026-12-14T12:00:00.000Z","what":"good 4, old name for the text","seq":4}',
    "\u0000\u0001 binary rubbish \ufffd",
  ].join("\n");
  const r = parseWeek(text);
  assert.deepEqual(r.events.map((e) => e.text), ["good 4, old name for the text", "good 3, with more fields", "good 2", "good 1"]);
  assert.deepEqual(r.events[1], { at: "2026-12-14T11:00:00.000Z", text: "good 3, with more fields", seq: 3 }, "only at, text and seq are shown");
  assert.equal(r.total, 4);
  assert.equal(r.bad, 16);
  assert.equal(parseWeek("garbage\nmore garbage").bad, 2);
});

test("parseWeek: a line that is in the file twice is shown once; file order does not matter", () => {
  const l1 = line("2026-12-14T08:00:00.000Z", "one", 1);
  const l2 = line("2026-12-14T09:00:00.000Z", "two", 2);
  const other = line("2026-12-14T08:30:00.000Z", "same seq as one, other time (counter started again)", 1);
  const r = parseWeek([l2, l1, l1, other, l2].join("\n"));
  assert.deepEqual(r.events.map((e) => e.text), ["two", "same seq as one, other time (counter started again)", "one"]);
  assert.equal(r.total, 3);
  assert.equal(r.bad, 0);
});

test("parseWeek: reads what planFlush + mergeFile wrote", () => {
  const repo = {};
  flushOnce(fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }, { at: "2026-12-16T03:00:00.000Z", what: "b" }]), repo);
  assert.deepEqual(parseWeek(repo["events/2026/W51.jsonl"]).events, [{ at: "2026-12-16T03:00:00.000Z", text: "b", seq: 2 }, { at: "2026-12-16T02:00:00.000Z", text: "a", seq: 1 }]);
});

// ---------------------------------------------------------------- 7. weekList

test("weekList: newest first, only events/YYYY/Www.jsonl", () => {
  const list = weekList([
    "events/2026/W51.jsonl", "events/2026/W05.jsonl", "events/2027/W01.jsonl", "events/2026/W53.jsonl", "events/2025/W52.jsonl", "events/2026/W50.jsonl",
    "events/index.json", "events/README.md", "events/2026", "events", "README.md", "profiles/tokens.json",
    "events/2026/W51.json", "events/2026/W51.jsonl.bak", "events/2026/W5.jsonl", "events/2026/W051.jsonl", "events/2026/w51.jsonl", "events/26/W51.jsonl",
    "events/2026/W00.jsonl", "events/2026/W54.jsonl", "events/2026/W99.jsonl", "events/2026/W51.2.jsonl", "old/events/2026/W51.jsonl", "events/2026/sub/W51.jsonl",
    "events/2026/W51.jsonl\n", " events/2026/W51.jsonl",
  ]);
  assert.deepEqual(list, [
    { key: "2027-W01", path: "events/2027/W01.jsonl" },
    { key: "2026-W53", path: "events/2026/W53.jsonl" },
    { key: "2026-W51", path: "events/2026/W51.jsonl" },
    { key: "2026-W50", path: "events/2026/W50.jsonl" },
    { key: "2026-W05", path: "events/2026/W05.jsonl" },
    { key: "2025-W52", path: "events/2025/W52.jsonl" },
  ]);
});

test("weekList: takes listing objects, drops repeats, survives rubbish", () => {
  const list = weekList([{ path: "events/2026/W51.jsonl", type: "blob", size: 10 }, "events/2026/W51.jsonl", "/events/2026/W52.jsonl", { name: "x" }, null, undefined, 5, {}, ["events/2026/W01.jsonl"]]);
  assert.deepEqual(list, [{ key: "2026-W52", path: "events/2026/W52.jsonl" }, { key: "2026-W51", path: "events/2026/W51.jsonl" }]);
  for (const bad of [undefined, null, "events/2026/W51.jsonl", {}, 5]) assert.deepEqual(weekList(bad), []);
  const input = Object.freeze(["events/2026/W02.jsonl", "events/2026/W10.jsonl"]);
  assert.deepEqual(weekList(input).map((w) => w.key), ["2026-W10", "2026-W02"]);
});

test("weekList: every path isoWeek makes is listed with the same key", () => {
  const paths = [];
  const keys = [];
  for (let t = ms("2026-11-30T12:00:00Z"); t <= ms("2027-02-01T12:00:00Z"); t += 7 * 86400000) { const w = isoWeek(t); paths.push(w.path); keys.push(w.key); }
  assert.deepEqual(weekList(paths), keys.map((key, i) => ({ key, path: paths[i] })).reverse());
  assert.equal(keys.includes("2026-W53"), true);
});

// ---------------------------------------------------------------- 8. validateEventsSettings

test("validateEventsSettings: good values and defaults", () => {
  assert.deepEqual(validateEventsSettings({ repo: "silicon-valley-mafia/github-mcp-config", branch: "main", identity: "main" }), { ok: true, value: { repo: "silicon-valley-mafia/github-mcp-config", branch: "main", identity: "main" } });
  assert.deepEqual(validateEventsSettings({ repo: "me/cfg" }), { ok: true, value: { repo: "me/cfg", branch: "main", identity: "main" } }, "branch and identity default to main");
  assert.deepEqual(validateEventsSettings({ repo: "  me/cfg ", branch: " ", identity: "" }).value, { repo: "me/cfg", branch: "main", identity: "main" });
  assert.deepEqual(validateEventsSettings({ repo: "me/cfg", branch: null, identity: null }).value, { repo: "me/cfg", branch: "main", identity: "main" });
  assert.equal(validateEventsSettings({ repo: "me/cfg", branch: "refs/heads/events" }).value.branch, "events");
  assert.equal(validateEventsSettings({ repo: "o/r\n" }).value.repo, "o/r", "white space around a value is cut off");
  for (const repo of ["a/b", "A-b-9/x", "o/.github", "o/a.b_c-d", "o/repo--name", `${"a".repeat(39)}/${"r".repeat(100)}`]) assert.equal(validateEventsSettings({ repo }).ok, true, repo);
  for (const branch of ["main", "events", "admin/events", "release-1.2", "a_b", "feature/x/y", "v1.0", "a".repeat(200)]) assert.equal(validateEventsSettings({ repo: "o/r", branch }).value.branch, branch, branch);
  for (const identity of ["main", "reserve", "my-app", "App_2", "tok.en", "a", "a".repeat(40)]) assert.equal(validateEventsSettings({ repo: "o/r", identity }).value.identity, identity, identity);
});

test("validateEventsSettings: repo must be owner/name", () => {
  const bad = [undefined, "", " ", "justname", "/name", "owner/", "a/b/c", "owner name/repo", "owner/re po", "-owner/repo", "owner-/repo", "ow--ner/repo", "owner/.", "owner/..", "owner/re:po", "owner/re?po", "owner/re#po",
    "https://github.com/o/r", "o/r\nx", "o\n/r", "o/../r", "ö/r", "o/r%2F", `${"a".repeat(40)}/r`, `o/${"r".repeat(101)}`, "o_o/r"];
  for (const repo of bad) {
    const r = validateEventsSettings({ repo });
    assert.equal(r.ok, undefined, JSON.stringify(repo));
    assert.equal(typeof r.error, "string");
    assert.match(r.error, /repo/);
  }
  for (const input of [undefined, null, "o/r", 5, []]) assert.match(validateEventsSettings(input).error, /repo is required/);
  for (const repo of [5, {}, ["o/r"], true]) assert.match(validateEventsSettings({ repo }).error, /must be text/);
});

test("validateEventsSettings: branch must be a safe git branch name", () => {
  const bad = ["a b", "a..b", "a~1", "a^", "a:b", "a?b", "a*b", "a[b", "a\\b", "a@{b", "/a", "a/", "a//b", ".a", "a/.b", "a.", "a.lock", "a.lock/b", "-a", "a\nb", "a\tb", "a\u0000b", "a\u007fb", "ünï", "a".repeat(201), "refs/heads/", "..", ".", "@", "a;rm -rf", "a$b", "a`b", "a'b", "a\"b", "a%2Fb", "a&b", "a|b", "a<b", "a>b", "a#b"];
  for (const branch of bad) {
    const r = validateEventsSettings({ repo: "o/r", branch });
    if (branch === "refs/heads/") { assert.equal(r.value.branch, "main"); continue; }
    assert.match(r.error || "", /branch/, JSON.stringify(branch));
    assert.equal(r.ok, undefined);
  }
  for (const branch of [5, {}, ["main"], false]) assert.match(validateEventsSettings({ repo: "o/r", branch }).error, /must be text/);
});

test("validateEventsSettings: identity is main or a token name", () => {
  const bad = ["my token", "a/b", "a:b", "tök", "a".repeat(41), "a\nb", "a b", "<x>", "a,b", "a@b", "a+b", "$(x)"];
  for (const identity of bad) {
    const r = validateEventsSettings({ repo: "o/r", identity });
    assert.match(r.error || "", /identity/, JSON.stringify(identity));
    assert.equal(r.ok, undefined);
  }
  for (const identity of [5, {}, ["main"], true]) assert.match(validateEventsSettings({ repo: "o/r", identity }).error, /must be text/);
});

test("validateEventsSettings: the answer holds only repo, branch and identity; the input is not changed", () => {
  const input = freeze({ repo: "o/r", branch: "events", identity: "reserve", token: "ghp_should_not_pass", extra: 1 });
  assert.deepEqual(validateEventsSettings(input), { ok: true, value: { repo: "o/r", branch: "events", identity: "reserve" } });
});

// ---------------------------------------------------------------- the whole way

test("end to end: events over a year boundary, a failed write, a retry, then the page view", () => {
  const repo = {};
  let o;
  const add = (iso, text) => { o = outboxAdd(o, { at: iso, what: text }, { now: ms("2027-01-05T00:00:00Z") }); };
  add("2026-12-27T23:59:59.999Z", "last ms of W52");
  add("2026-12-28T00:00:00.000Z", "first ms of W53");
  add("2026-12-31T23:59:59.999Z", "new year's eve");
  add("2027-01-01T00:00:00.000Z", "new year, still W53");
  add("2027-01-03T23:59:59.999Z", "last ms of W53");
  add("2027-01-04T00:00:00.000Z", "first ms of 2027-W01");
  assert.throws(() => flushOnce(o, repo, { failAt: 2 }));
  add("2027-01-04T08:00:00.000Z", "login ok (passcode)");
  o = flushOnce(o, repo);
  assert.equal(o.items.length, 0);
  assert.equal(o.seq, 7);
  assert.deepEqual(weekList(Object.keys(repo)), [{ key: "2027-W01", path: "events/2027/W01.jsonl" }, { key: "2026-W53", path: "events/2026/W53.jsonl" }, { key: "2026-W52", path: "events/2026/W52.jsonl" }]);
  assert.deepEqual(parseWeek(repo["events/2026/W52.jsonl"]).events.map((e) => e.text), ["last ms of W52"]);
  assert.deepEqual(parseWeek(repo["events/2026/W53.jsonl"]).events.map((e) => e.text), ["last ms of W53", "new year, still W53", "new year's eve", "first ms of W53"]);
  assert.deepEqual(parseWeek(repo["events/2027/W01.jsonl"]).events.map((e) => e.seq), [7, 6]);
});
