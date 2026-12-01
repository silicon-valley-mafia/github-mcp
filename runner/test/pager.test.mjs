import test from "node:test";
import assert from "node:assert/strict";
import { pageMode, augmentTool, autoPage, makePager } from "../pager.mjs";

const pageTool = { name: "list_commits", inputSchema: { type: "object", properties: { owner: {}, page: {}, perPage: {} } } };
const cursorTool = { name: "list_issues", inputSchema: { type: "object", properties: { owner: {}, after: {}, perPage: {} } } };
const plainTool = { name: "get_me", inputSchema: { type: "object", properties: {} } };
const cfg = { timeMs: 40000 };
const reply = (id, v, extra = {}) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(v) }], ...extra } });
const body = (r) => JSON.parse(r.result.content[0].text);

// Fake page-number API over N items: returns an array page.
function pageApi(n, { failAt } = {}) {
  const calls = [];
  return { calls, call: async (a) => {
    calls.push(a);
    if (failAt && a.page === failAt) return { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "boom: 502" }], isError: true } };
    const per = a.perPage, from = (a.page - 1) * per;
    return reply(1, Array.from({ length: Math.max(0, Math.min(per, n - from)) }, (_, i) => ({ n: from + i })));
  } };
}
// Fake cursor API: {issues:[...], pageInfo:{hasNextPage,endCursor}, totalCount}
function cursorApi(n) {
  const calls = [];
  return { calls, call: async (a) => {
    calls.push(a);
    const per = a.perPage, from = a.after ? Number(a.after.slice(1)) : 0;
    const to = Math.min(n, from + per);
    return reply(1, { issues: Array.from({ length: to - from }, (_, i) => ({ n: from + i })), pageInfo: { hasNextPage: to < n, endCursor: `c${to}` }, totalCount: n });
  } };
}

test("pageMode + augmentTool (copies, plain tools untouched)", () => {
  assert.equal(pageMode(pageTool), "page");
  assert.equal(pageMode(cursorTool), "cursor");
  assert.equal(pageMode(plainTool), null);
  const a = augmentTool(pageTool);
  assert.ok(a.inputSchema.properties.all_pages && a.inputSchema.properties.max_items);
  assert.equal(pageTool.inputSchema.properties.all_pages, undefined, "original not mutated");
  assert.equal(augmentTool(plainTool), plainTool);
});

test("without all_pages: one call, the extra args are stripped", async () => {
  const api = pageApi(500);
  await autoPage({ tool: pageTool, args: { owner: "o", page: 2, perPage: 10, max_items: 5 }, call: api.call, cfg });
  assert.deepEqual(api.calls, [{ owner: "o", page: 2, perPage: 10 }]);
});

test("page mode: complete list in whole pages", async () => {
  const api = pageApi(250);
  const r = await autoPage({ tool: pageTool, args: { owner: "o", all_pages: true, max_items: 1000 }, call: api.call, cfg });
  const v = body(r);
  assert.equal(v.items.length, 250);
  assert.deepEqual(v._auto_paging, { pages: 3, items: 250, complete: true, stopped_by: "complete", next: null });
  assert.ok(!api.calls.some((c) => "all_pages" in c || "max_items" in c), "never forwarded");
});

test("page mode: max_items stop gives an exact next page", async () => {
  const api = pageApi(1000);
  const r = await autoPage({ tool: pageTool, args: { all_pages: true, max_items: 150 }, call: api.call, cfg });
  const v = body(r);
  assert.equal(v._auto_paging.stopped_by, "max_items");
  // perPage = min(100, 150) = 100 -> 2 whole pages = 200 items, next = page 3
  assert.equal(v.items.length, 200);
  assert.deepEqual(v._auto_paging.next, { page: 3, perPage: 100 });
  const more = await api.call({ page: 3, perPage: 100 });
  assert.equal(body(more)[0].n, 200, "continuation starts right after");
});

test("small max_items shrinks perPage", async () => {
  const api = pageApi(1000);
  const r = await autoPage({ tool: pageTool, args: { all_pages: true, max_items: 30 }, call: api.call, cfg });
  assert.equal(body(r).items.length, 30);
  assert.equal(api.calls[0].perPage, 30);
});

test("cursor mode: follows endCursor; pageInfo describes the last page; next.after exact", async () => {
  const api = cursorApi(450);
  const r = await autoPage({ tool: cursorTool, args: { all_pages: true, max_items: 300 }, call: api.call, cfg });
  const v = body(r);
  assert.equal(v.issues.length, 300);
  assert.equal(v.totalCount, 450);
  assert.deepEqual(v.pageInfo, { hasNextPage: true, endCursor: "c300" });
  assert.deepEqual(v._auto_paging.next, { after: "c300" });
  const all = await autoPage({ tool: cursorTool, args: { all_pages: true, max_items: 1000 }, call: cursorApi(450).call, cfg });
  assert.equal(body(all)._auto_paging.complete, true);
  assert.equal(body(all).issues.length, 450);
});

test("a failing later page: pages so far kept, error reported, next = the failed page", async () => {
  const api = pageApi(1000, { failAt: 3 });
  const v = body(await autoPage({ tool: pageTool, args: { all_pages: true, max_items: 1000 }, call: api.call, cfg }));
  assert.equal(v.items.length, 200);
  assert.equal(v._auto_paging.stopped_by, "error");
  assert.match(v._auto_paging.error, /boom/);
  assert.deepEqual(v._auto_paging.next, { page: 3, perPage: 100 });
});

test("first page error passes through unchanged", async () => {
  const api = pageApi(1000, { failAt: 1 });
  const r = await autoPage({ tool: pageTool, args: { all_pages: true }, call: api.call, cfg });
  assert.equal(r.result.isError, true);
});

test("reply budget: the crossing page is NOT added, next re-fetches it", async () => {
  const api = pageApi(1000);
  const v = body(await autoPage({ tool: pageTool, args: { all_pages: true, max_items: 1000 }, call: api.call, cfg, maxChars: 9000 }));
  assert.equal(v._auto_paging.stopped_by, "reply_budget");
  assert.equal(v.items.length % 100, 0);
  const nextPage = v._auto_paging.next.page;
  assert.equal((nextPage - 1) * 100, v.items.length, "next page starts exactly after the last item kept");
});

test("time budget stops between pages", async () => {
  let t = 0;
  const api = pageApi(1000);
  const call = async (a) => { t += 30000; return api.call(a); };
  const v = body(await autoPage({ tool: pageTool, args: { all_pages: true, max_items: 1000 }, call, cfg, now: () => t }));
  assert.equal(v._auto_paging.stopped_by, "time");
  assert.deepEqual(v._auto_paging.next, { page: 3, perPage: 100 });
});

test("makePager: tools/list augmented, call learns the tool lazily, id kept, stats", async () => {
  const inner = async (_u, _t, b) => {
    if (b.method === "tools/list") return { jsonrpc: "2.0", id: b.id, result: { tools: [pageTool, plainTool] } };
    const a = b.params.arguments; const per = a.perPage, from = (a.page - 1) * per;
    return reply(b.id, Array.from({ length: Math.max(0, Math.min(per, 120 - from)) }, (_, i) => from + i));
  };
  const p = makePager(cfg);
  const off = p.official(inner);
  // call BEFORE any tools/list: pager fetches the list itself
  const r = await off("u", "t", { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list_commits", arguments: { all_pages: true } } });
  assert.equal(r.id, 7);
  assert.equal(body(r).items.length, 120);
  const l = await off("u", "t", { jsonrpc: "2.0", id: 8, method: "tools/list" });
  assert.ok(l.result.tools[0].inputSchema.properties.all_pages);
  assert.equal(l.result.tools[1].inputSchema.properties.all_pages, undefined);
  // unknown tool with all_pages: args stripped, passed through
  let seen;
  const off2 = makePager(cfg).official(async (_u, _t, b) => { if (b.method === "tools/list") return { result: { tools: [] } }; seen = b.params.arguments; return reply(b.id, []); });
  await off2("u", "t", { id: 9, method: "tools/call", params: { name: "x", arguments: { q: 1, all_pages: true } } });
  assert.deepEqual(seen, { q: 1 });
  assert.equal(p.stats().paged_calls, 1);
  assert.equal(p.stats().pages, 2);
});
