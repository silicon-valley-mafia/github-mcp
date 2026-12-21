// Auto-paging with a cap (TODO-6 output shaping, research item #13): one call with `all_pages: true` makes the runner
// fetch the following pages itself, for every official / hosted list tool that pages by `page`+`perPage` or by
// `after` cursor. Never unbounded, never silently incomplete:
//  - whole pages when possible, whole items with page_offset on oversized first pages: `_auto_paging.next` = the arguments for the next call
//    ({page, perPage} or {after}); null when the list is complete;
//  - stops at max_items (default 200, max 1000; whole pages), max 20 pages, the time budget (AUTO_PAGING_MS,
//    default 40 s - clients time out at 60-120 s) or the reply budget (OUTPUT_MAX_CHARS; the page that would cross it
//    is not added, unless it is the first);
//  - a failing later page stops paging and is reported (`_auto_paging.error`); the pages already fetched are kept.
// tools/list: the paging arguments are added to the schema of every pageable tool (copies; nothing is mutated).
// They are removed before the call is forwarded, so the official server never sees them.
export const MAX_ITEMS_DEFAULT = 200, MAX_ITEMS_CAP = 1000, MAX_PAGES = 20;

export function pagerConfig(env = process.env) {
  const n = Number(env.AUTO_PAGING_MS);
  return { timeMs: Number.isFinite(n) && n >= 5000 && n <= 110000 ? Math.round(n) : 40000 };
}

// "page" | "cursor" | null for a tool definition.
export function pageMode(tool, args = {}) {
  const p = tool && tool.inputSchema && tool.inputSchema.properties;
  if (!p) return null;
  if (tool.name === 'pull_request_read' && args.method && p.page && args.method !== 'get_review_comments') {
    return ['get_files','get_commits','get_reviews','get_comments','get_check_runs'].includes(args.method) ? 'page' : null;
  }
  if (p.after) return "cursor";
  if (p.page && (p.perPage || p.per_page)) return "page";
  return null;
}

export function augmentTool(tool) {
  const mode = pageMode(tool);
  if (!mode) return tool;
  const s = tool.inputSchema;
  return {
    ...tool,
    description: `${tool.description || ""} [custom-github-mcp: all_pages=true fetches the following pages too, capped by max_items; the reply's _auto_paging.next continues exactly]`.trim(),
    inputSchema: { ...s, properties: { ...s.properties,
      all_pages: { type: "boolean", description: "Fetch more pages, capped. If the first page is oversized, continue with _auto_paging.next including page_offset. Default false." },
      page_offset: {type:'integer', minimum:0, description:'With all_pages: skip exactly this many already returned items in the starting page. Use _auto_paging.next.'},
      max_items: { type: "integer", description: `With all_pages: stop after about this many items (default ${MAX_ITEMS_DEFAULT}, max ${MAX_ITEMS_CAP}; whole pages)` },
    } },
  };
}

const ser = (v) => JSON.stringify(v, null, 1);
function textOf(reply) {
  const c = reply && reply.result && Array.isArray(reply.result.content) ? reply.result.content : [];
  const t = c.find((x) => x && x.type === "text" && typeof x.text === "string");
  return t ? t.text : null;
}
function parse(reply) {
  const t = textOf(reply);
  if (t === null) return undefined;
  try { return JSON.parse(t); } catch { return undefined; }
}
// Path of the longest array (by items) in v, depth <= 3.
function listPath(v, path = [], depth = 0, best = null) {
  if (Array.isArray(v)) { if (!best || v.length > best.n) best = { path, n: v.length }; return best; }
  if (!v || typeof v !== "object" || depth >= 3) return best;
  for (const [k, x] of Object.entries(v)) best = listPath(x, [...path, k], depth + 1, best);
  return best;
}
const getAt = (v, p) => p.reduce((o, k) => (o == null ? undefined : o[k]), v);
function setAt(v, p, x) {
  if (!p.length) return x;
  return { ...v, [p[0]]: setAt(v?.[p[0]], p.slice(1), x) };
}
// GraphQL-style pageInfo anywhere (depth <= 3).
function pageInfo(v, depth = 0) {
  if (!v || typeof v !== "object" || depth > 3) return null;
  if ("hasNextPage" in v && "endCursor" in v) return v;
  for (const x of Object.values(v)) { const r = pageInfo(x, depth + 1); if (r) return r; }
  return null;
}
const isErr = (r) => !r || r.error || (r.result && r.result.isError);

// Runs one paged call. call(args) -> JSON-RPC reply. Returns a reply.
export async function autoPage({ tool, args, call, cfg, maxChars, now = Date.now }) {
  const mode = pageMode(tool, args || {});
  const { all_pages, max_items, page_offset: skip = 0, ...base } = args || {};
  if (!Number.isSafeInteger(skip) || skip < 0 || (skip && (!mode || !all_pages))) throw Error('page_offset requires all_pages and a non-negative integer');
  if (!all_pages || !mode) return call(base);
  const want = Math.min(MAX_ITEMS_CAP, Math.max(1, Number(max_items) || MAX_ITEMS_DEFAULT));
  const perKey = mode === "page" ? (tool.inputSchema.properties.perPage ? "perPage" : "per_page") : (tool.inputSchema.properties.perPage ? "perPage" : null);
  const per = Math.min(100, Math.max(1, Number(base[perKey]) || (mode === 'page' && Number(base.page)>1 ? 100 : want)));
  if (tool.name === 'pull_request_read') {
    if (mode === 'page') delete base.after; else delete base.page;
  }
  const deadline = now() + Math.min(cfg.timeMs ?? 40000,105000);
  const limitChars = maxChars ? maxChars - 2000 : Infinity;

  let pageNo = mode === "page" ? Math.max(1, Number(base.page) || 1) : null;
  let cursor = mode === "cursor" ? base.after : undefined;
  const pageArgs = () => ({ ...base, ...(perKey ? { [perKey]: per } : {}), ...(mode === "page" ? { page: pageNo } : cursor ? { after: cursor } : {}) });

  // Bound the caller's wait even when a later upstream body stalls.
  const fetchPage = async () => {
    const left = Math.max(1,deadline-now());
    let timer;
    try {
      return await Promise.race([call(pageArgs()),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('Page deadline exceeded')),left);
      })]);
    } finally {clearTimeout(timer);}
  };
  const first = await fetchPage();
  const v0 = parse(first);
  if (isErr(first) || v0 === undefined) return first; // errors and non-JSON replies pass through unchanged
  const lp = listPath(v0);
  if (!lp) return first;
  const rows = getAt(v0, lp.path);
  if (skip > rows.length) throw Error('page_offset exceeds the returned page; check for changes and restart pagination');
  let items = rows.slice(skip), pages = 1, lastLen = rows.length;
  let merged = setAt(v0, lp.path, items);
  // Keep the original upstream page boundaries. A cursor names the start of
  // the source page, NOT its end: the latter would skip undelivered rows.
  const partialLimit = maxChars - Math.min(256, Math.floor(maxChars / 20));
  if (maxChars && items.length && ser(merged).length > maxChars - 500) {
    const partial = n => {
      const next = {all_pages:true, ...(mode === 'page' ? {page:pageNo} : cursor ? {after:cursor} : {}),
        ...(perKey ? {[perKey]:per} : {}), page_offset:skip+n};
      const meta = {pages:0,items:n,complete:false,stopped_by:'reply_budget',next};
      if (!n) meta.error = 'A single item exceeds the reply budget. Narrow the query or increase OUTPUT_MAX_CHARS before retrying.';
      const prefix = items.slice(0,n);
      let body = Array.isArray(v0) ? {items:prefix} : setAt(v0,lp.path,prefix);
      if (mode === 'cursor') body = setPageInfo(body,{hasNextPage:true,endCursor:null});
      const out = {...body,_auto_paging:meta};
      if (ser(out).length <= partialLimit) return out;
      // Large sibling metadata must not crowd out otherwise deliverable rows.
      return {...setAt({},lp.path.length ? lp.path : ['items'],prefix),_auto_paging:meta};
    };
    let lo = 0, hi = items.length;
    while (lo < hi) {
      const mid = Math.ceil((lo+hi)/2);
      if (ser(partial(mid)).length <= partialLimit) lo=mid; else hi=mid-1;
    }
    if (!lo && ser(partial(1)).length <= maxChars) lo=1; // do not strand an otherwise deliverable item
    if (lo === items.length && ser(merged).length > maxChars - 500) {
      // All rows fit once bulky sibling fields are removed. Preserve the
      // real page boundary and cursor evidence from v0 for the next step.
      merged = lp.path.length ? setAt({},lp.path,items) : items;
    } else if (lo < items.length) {
      const out = partial(lo);
      return {...first,result:{...first.result,content:[{type:'text',text:ser(out)}],
        ...(first.result.structuredContent !== undefined ? {structuredContent:out} : {})}};
    }
  }
  let info = mode === "cursor" ? pageInfo(v0) : null;
  let stop = null; let error = null;
  const hasMore = () => (mode === "page" ? lastLen >= per : !!(info && info.hasNextPage && info.endCursor));
  for (;;) {
    if (mode === 'cursor' && (typeof info?.hasNextPage !== 'boolean' ||
        (info.hasNextPage && (!info.endCursor || info.endCursor === cursor)))) {
      stop = 'error'; error = 'Missing or non-advancing pageInfo; cannot safely resume.'; break;
    }
    if (!hasMore()) { stop = "complete"; break; }
    if (items.length >= want) { stop = "max_items"; break; }
    if (pages >= MAX_PAGES) { stop = "max_pages"; break; }
    if (now() >= deadline) { stop = "time"; break; }
    if (mode === "page") pageNo++; else cursor = info.endCursor;
    let r;
    try { r = await fetchPage(); }
    catch { stop = 'error'; error = 'Could not read the next page'; break; }
    const v = parse(r);
    const arr = v === undefined ? undefined : getAt(v, lp.path);
    if (isErr(r) || !Array.isArray(arr)) {
      error = String(textOf(r) || (r && r.error && r.error.message) || "page could not be read").slice(0, 300);
      stop = "error"; break;
    }
    const next = items.concat(arr);
    if (ser(setAt(merged, lp.path, next)).length > limitChars) { stop = "reply_budget"; break; } // not added: next call re-fetches it
    items = next; pages++; lastLen = arr.length;
    if (mode === "cursor") info = pageInfo(v);
  }
  const complete = stop === "complete";
  const nextArgs = complete || error?.startsWith('Missing or non-advancing') ? null
    : mode === "page" ? { page: stop === "max_items" || stop === "max_pages" || stop === "time" ? pageNo + 1 : pageNo, [perKey]: per }
      : { after: stop === "max_items" || stop === "max_pages" || stop === "time" ? info && info.endCursor : cursor };
  // Callers merge next over their previous arguments. Clear the consumed
  // offset on a new page, but keep it when cursor evidence failed on this one.
  if (nextArgs && skip) {
    nextArgs.page_offset = stop === 'error' && mode === 'cursor' && cursor === base.after ? skip : 0;
    if (perKey) nextArgs[perKey] = per;
    nextArgs.all_pages = true;
  }
  const meta = { pages, items: items.length, complete, stopped_by: stop, next: nextArgs, ...(error ? { error } : {}) };
  merged = setAt(merged, lp.path, items);
  if (mode === "cursor" && info) merged = setPageInfo(merged, info);
  let out = Array.isArray(merged) ? { items: merged, _auto_paging: meta } : { ...merged, _auto_paging: meta };
  if (maxChars && ser(out).length > maxChars) {
    // Preserve rows over optional page metadata, including a long error string.
    if (meta.error) meta.error = 'Page incomplete';
    out = {...setAt({},lp.path.length ? lp.path : ['items'],items),_auto_paging:meta};
  }
  const res = { ...first.result, content: [{ type: "text", text: ser(out) }] };
  if (first.result.structuredContent !== undefined) res.structuredContent = out;
  return { ...first, result: res };
}
// Make the merged reply's pageInfo describe the LAST page added (so a client reading pageInfo also continues right).
function setPageInfo(v, info, depth = 0) {
  if (!v || typeof v !== "object" || Array.isArray(v) || depth > 3) return v;
  if ("hasNextPage" in v && "endCursor" in v) return { ...v, hasNextPage: info.hasNextPage, endCursor: info.endCursor };
  const o = { ...v };
  for (const [k, x] of Object.entries(v)) if (x && typeof x === "object" && !Array.isArray(x)) o[k] = setPageInfo(x, info, depth + 1);
  return o;
}

export function makePager(cfg = pagerConfig(), getMaxChars = () => 0) {
  const tools = new Map(); // name -> original tool definition
  const stats = { paged_calls: 0, pages: 0 };
  const learn = (list) => list.map((t) => { if (pageMode(t)) tools.set(t.name, t); return augmentTool(t); });
  const onList = (r) => (r && r.result && Array.isArray(r.result.tools) ? { ...r, result: { ...r.result, tools: learn(r.result.tools) } } : r);
  async function handleCall(msg, send, list) {
    const p = msg.params || {};
    const a = p.arguments || {};
    if (!("all_pages" in a) && !("max_items" in a) && !("page_offset" in a)) return send(msg);
    let tool = tools.get(p.name);
    if (!tool && a.all_pages) { await list(); tool = tools.get(p.name); }
    if (!tool) { if (a.page_offset !== undefined) throw Error('page_offset requires a discovered pageable tool'); const { all_pages, max_items, ...rest } = a; return send({ ...msg, params: { ...p, arguments: rest } }); }
    let n = 0;
    const r = await autoPage({ tool, args: a, cfg, maxChars: getMaxChars(),
      call: (args) => { n++; return send({ ...msg, id: n === 1 ? msg.id : `${msg.id}-p${n}`, params: { ...p, arguments: args } }); } });
    if (a.all_pages) { stats.paged_calls++; stats.pages += n; }
    return r && r.id !== msg.id ? { ...r, id: msg.id } : r;
  }
  return {
    stats: () => ({ ...cfg, ...stats, pageable_tools: tools.size }),
    official(inner) {
      return async (gmsUrl, token, body) => {
        if (body && body.method === "tools/list") return onList(await inner(gmsUrl, token, body));
        if (body && body.method === "tools/call") {
          return handleCall(body, (m) => inner(gmsUrl, token, m),
            async () => onList(await inner(gmsUrl, token, { jsonrpc: "2.0", id: "pager-list", method: "tools/list", params: {} })));
        }
        return inner(gmsUrl, token, body);
      };
    },
    remote(remote) {
      if (!remote) return remote;
      return { ...remote, call: async (msg) => {
        if (msg && msg.method === "tools/list") return onList(await remote.call(msg));
        if (msg && msg.method === "tools/call") {
          return handleCall(msg, (m) => remote.call(m),
            async () => onList(await remote.call({ jsonrpc: "2.0", id: "pager-rlist", method: "tools/list", params: {} })));
        }
        return remote.call(msg);
      } };
    },
  };
}
