// Output shaping (TODO-6 "output shaping", research items #9 + #12): a reply budget for every tool result.
// A result whose text is over OUTPUT_MAX_CHARS is trimmed HONESTLY - never silently:
//  - JSON text: the biggest list inside is shortened (the JSON stays valid) or, if the bulk is one long string
//    (e.g. a log), its middle is cut (head + tail kept); a note says what was cut and how to get the rest;
//  - plain text: the head is kept, plus the same note.
// Exact-bytes tools (read_file_any_size, read_blob, read_file_padded, ...) are never touched: they have their own
// size controls and a cut would corrupt base64. Only "text" content items are shaped; resources are left alone.
// Variable OUTPUT_MAX_CHARS: 10000..2000000 (default 100000); "off" or 0 = no budget.
export const SHAPING_EXEMPT = new Set([
  "read_file_any_size", "read_blob", "read_file_padded", "upload_chunk", "server_info", "wake_runner",
  "fetch_url", // base64 slices: own size controls (max_inline_bytes)
  "download_folder", // zip slices / file contents: own size controls (max_inline_bytes, file_limit, manifest_limit)
]);
export const DEFAULT_MAX_CHARS = 100000;

export function shapingConfig(env = process.env) {
  const raw = String(env.OUTPUT_MAX_CHARS ?? "").trim().toLowerCase();
  if (raw === "off" || raw === "0") return { enabled: false, maxChars: 0 };
  const n = Number(raw);
  const ok = raw !== "" && Number.isFinite(n) && n >= 10000 && n <= 2000000;
  return { enabled: true, maxChars: ok ? Math.round(n) : DEFAULT_MAX_CHARS };
}

const NOTE_ROOM = 400; // characters kept free for the note / markers
const ser = (v) => JSON.stringify(v, null, 1);

// Biggest array or string anywhere in v (depth <= 4), by serialized size. Returns { path: [...keys], kind, size }.
function biggest(v, path = [], depth = 0, best = null) {
  const consider = (val, p) => {
    if (Array.isArray(val) || typeof val === "string") {
      const size = typeof val === "string" ? val.length : ser(val).length;
      if (!best || size > best.size) best = { path: p, kind: Array.isArray(val) ? "list" : "text", size };
    }
  };
  if (path.length === 0) consider(v, []);
  if (depth >= 4 || v === null || typeof v !== "object") return best;
  for (const [k, val] of Object.entries(v)) {
    consider(val, [...path, k]);
    if (val && typeof val === "object") best = biggest(val, [...path, k], depth + 1, best);
  }
  return best;
}
const getAt = (v, p) => p.reduce((o, k) => o[k], v);
function setAt(v, p, x) {
  if (p.length === 0) return x;
  const copy = Array.isArray(v) ? v.slice() : { ...v };
  copy[p[0]] = setAt(v[p[0]], p.slice(1), x);
  return copy;
}
const pathName = (p) => (p.length ? p.map((k) => (typeof k === "number" || /^\d+$/.test(k) ? `[${k}]` : `.${k}`)).join("").replace(/^\./, "") : "(top level)");

function cutString(s, keep) {
  if (s.length <= keep) return s;
  const head = Math.ceil(keep * 0.5), tail = Math.max(0, keep - head);
  return `${s.slice(0, head)}\n...[${s.length - head - tail} characters cut by the reply budget]...\n${s.slice(s.length - tail)}`;
}

// Never turn a large failure into an empty success. Keep small control fields
// verbatim; never present a shortened cursor or identifier as usable.
function summary(value, budget) {
  const out = {};
  for (const k of ['failed','refused','outcome_unknown','isError','ok','success','written','status','code','commit','candidate_commit','sha','id','receipt_id','next_offset','next_page','next_cursor','continuation_token','next','_auto_paging','receipt','partly_saved','error','reason','message','errors']) {
    if (!Object.hasOwn(value,k)) continue;
    const v = value[k];
    if (ser({...out,[k]:v}).length <= budget - 300) out[k]=v;
    else if (/^(error|reason|message|errors)$/.test(k)) out[k] = cutString(typeof v === 'string' ? v : ser(v), 120);
    else if (k === 'partly_saved') out[k]=true;
    else out[k+'_omitted']=true;
  }
  return out;
}

// Shape one JSON value to fit maxChars. Returns { value, info } (info null = untouched).
export function fitJson(value, maxChars) {
  const total = ser(value).length;
  if (total <= maxChars) return { value, info: null };
  const budget = Math.max(1000, maxChars - NOTE_ROOM);
  let cur = value;
  // Up to 3 rounds: shorten the biggest list / string each time.
  for (let round = 0; round < 3 && ser(cur).length > budget; round++) {
    const b = biggest(cur);
    if (!b) break;
    const target = getAt(cur, b.path);
    const over = ser(cur).length - budget;
    if (b.kind === "list") {
      let lo = 0, hi = target.length; // largest k with size <= budget
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (ser(setAt(cur, b.path, target.slice(0, mid))).length <= budget) lo = mid; else hi = mid - 1;
      }
      const info = { kind: "list", at: pathName(b.path), returned: lo, total: target.length };
      cur = setAt(cur, b.path, target.slice(0, lo));
      if (ser(cur).length <= budget) return { value: cur, info: { ...info, chars_before: total } };
      if (lo === 0) continue;
    } else {
      const keep = Math.max(0, target.length - over - 80);
      cur = setAt(cur, b.path, cutString(target, keep));
      if (ser(cur).length <= budget) {
        return { value: cur, info: { kind: "text", at: pathName(b.path), returned: keep, total: target.length, chars_before: total } };
      }
    }
  }
  return { value: summary(value, budget), info: { kind: 'summary', chars_before: total } };
}

export function noteFor(info, maxChars) {
  const what = info.kind === 'summary' ? 'showing only a result summary' : info.kind === "list"
    ? `showing ${info.returned} of ${info.total} items of ${info.at}`
    : info.kind === "text"
      ? `kept the first and last part of ${info.at} (${info.returned} of ${info.total} characters; the middle was cut)`
      : `kept the first ${info.returned} of ${info.total} characters`;
  return `OUTPUT TRIMMED by custom-github-mcp (reply budget ${maxChars} characters; full reply ${info.chars_before}): ${what}. ` +
    "Only the displayed reply was shortened. For reads, use paging or narrower filters. Verify writes before retrying.";
}

// Shape one text string. Returns { text, info } (info null = untouched).
export function shapeText(text, maxChars) {
  if (typeof text !== "string" || text.length <= maxChars) return { text, info: null };
  let parsed;
  const t = text.trim();
  if (t.startsWith("{") || t.startsWith("[")) { try { parsed = JSON.parse(t); } catch {} }
  if (parsed !== undefined) {
    const r = fitJson(parsed, maxChars);
    if (r.value !== null) return { text: ser(r.value), info: r.info, value: r.value };
  }
  const keep = Math.max(1000, maxChars - NOTE_ROOM);
  return { text: text.slice(0, keep), info: { kind: "raw", returned: keep, total: text.length, chars_before: text.length } };
}

// Shape a JSON-RPC reply from a tools/call. Returns the (possibly new) reply; counts into stats.
export function shapeReply(reply, toolName, cfg, stats) {
  if (!cfg.enabled || SHAPING_EXEMPT.has(toolName)) return reply;
  const res = reply && reply.result;
  if (!res || !Array.isArray(res.content)) return reply;
  let changed = false;
  const notes = [];
  // Budget is for the whole reply: share it between the text items by size.
  const textItems = res.content.filter((c) => c && c.type === "text" && typeof c.text === "string");
  const totalText = textItems.reduce((n, c) => n + c.text.length, 0);
  if (totalText <= cfg.maxChars) return reply;
  let structured = res.structuredContent;
  const content = res.content.map((c) => {
    if (!(c && c.type === "text" && typeof c.text === "string")) return c;
    const share = Math.max(10000, Math.floor(cfg.maxChars * (c.text.length / totalText)));
    const r = shapeText(c.text, share);
    if (!r.info) return c;
    changed = true;
    notes.push(noteFor(r.info, cfg.maxChars));
    if (r.value !== undefined && structured && typeof structured === "object") structured = r.value;
    return { ...c, text: r.text };
  });
  if (!changed) return reply;
  if (stats) stats.trimmed++;
  const out = { ...res, content: [...content, ...notes.map((text) => ({ type: "text", text }))] };
  if (res.structuredContent !== undefined) {
    if (structured === res.structuredContent) delete out.structuredContent; // could not shape it: do not resend it
    else out.structuredContent = structured;
  }
  return { ...reply, result: out };
}

// Shape a plain result object of one of our own tools (before it is stringified). Adds _output_trimmed.
export function shapeObject(out, toolName, cfg, stats) {
  if (!cfg.enabled || SHAPING_EXEMPT.has(toolName) || out === null || typeof out !== "object") return out;
  const r = fitJson(out, cfg.maxChars);
  if (!r.info) return out;
  if (stats) stats.trimmed++;
  if (r.value === null) {
    return { _output_trimmed: { note: noteFor({ ...r.info, returned: 0, total: r.info.chars_before }, cfg.maxChars) } };
  }
  const note = noteFor(r.info, cfg.maxChars);
  if (Array.isArray(r.value)) return { items: r.value, _output_trimmed: note };
  const v = { ...r.value, _output_trimmed: note };
  // Paged replies (list_files: offset / returned / next_offset): keep the paging fields true after a list cut, so
  // next_offset continues exactly where the trimmed reply stopped.
  if (r.info.kind === "list" && Number.isInteger(v.offset) && "next_offset" in v) {
    v.returned = r.info.returned;
    v.next_offset = v.offset + r.info.returned;
    if ("truncated_by_limit" in v) v.truncated_by_limit = true;
  }
  return v;
}

// Wrappers used by server.mjs.
export function makeShaper(cfg = shapingConfig()) {
  const stats = { trimmed: 0 };
  return {
    config: cfg, stats: () => ({ ...cfg, ...stats }),
    object: (out, name) => shapeObject(out, name, cfg, stats),
    official(callOfficialImpl) {
      return async (gmsUrl, token, body) => {
        const r = await callOfficialImpl(gmsUrl, token, body);
        return body && body.method === "tools/call" ? shapeReply(r, body.params && body.params.name, cfg, stats) : r;
      };
    },
    remote(remote) {
      if (!remote) return remote;
      return { ...remote, call: async (msg) => {
        const r = await remote.call(msg);
        return msg && msg.method === "tools/call" ? shapeReply(r, msg.params && msg.params.name, cfg, stats) : r;
      } };
    },
    tools(tools) {
      const out = {};
      for (const [name, fn] of Object.entries(tools)) out[name] = async (a) => shapeObject(await fn(a), name, cfg, stats);
      return out;
    },
  };
}
