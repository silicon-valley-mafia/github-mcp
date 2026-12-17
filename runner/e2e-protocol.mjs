// Live dual-era check of this deployment's Worker: speaks MCP 2026-07-28 (no handshake) and the legacy handshake
// against the same /mcp address. Read-only: calls only server/discover, tools/list, wake_runner, server_info,
// list_commits (auto-paging) and list_files (fields), three request-size probes (#79 part 4), plus two Origin-check probes (tools/list with a foreign and with
// the Worker's own Origin header).
// Env: WORKER_URL, MCP_KEY. Writes e2e/protocol-result.md; exits 1 on any FAIL.
import { mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const base = String(process.env.WORKER_URL || "").replace(/\/+$/, "");
const key = String(process.env.MCP_KEY || "").split(/[\s,]+/).filter((k) => k.length >= 16)[0];
if (!base || !key) { console.error("WORKER_URL and MCP_KEY are required"); process.exit(2); }

const V = "2026-07-28";
const META = { "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "e2e-protocol", version: "1" } };
let nextId = 1;
async function post(method, params, headers) {
  const id = nextId++;
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}`, "x-mcp-test": "1", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }),
  });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch {
    const line = text.split(/\r?\n/).filter((l) => l.startsWith("data:")).pop();
    try { body = line ? JSON.parse(line.slice(5)) : null; } catch {}
  }
  return { status: r.status, body };
}
const modern = (method, params = {}, name, version = V) => post(method, { ...params, _meta: { ...META, "io.modelcontextprotocol/protocolVersion": version } },
  { "mcp-protocol-version": version, "mcp-method": method, ...(name ? { "mcp-name": name } : {}) });

const rows = [];
let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed++;
  const line = `${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`;
  console.log(line);
  rows.push(`| ${ok ? "PASS" : "**FAIL**"} | ${name} | ${String(detail).replace(/\|/g, "/").slice(0, 160)} |`);
}
// A warning row: reported (and annotated in GitHub Actions) but never fails the run.
let warned = 0;
function warn(name, detail = "") {
  warned++;
  console.log(`WARN ${name}${detail ? ` - ${detail}` : ""}`);
  if (process.env.GITHUB_ACTIONS) console.log(`::warning title=${name.replace(/[:,\r\n]/g, " ")}::${String(detail).replace(/\r?\n/g, " ")}`);
  rows.push(`| WARN | ${name} | ${String(detail).replace(/\|/g, "/").slice(0, 300)} |`);
}
const SI = "io.modelcontextprotocol/serverInfo";

try {
  // modern
  let r = await modern("server/discover");
  const d = r.body && r.body.result;
  check("modern: server/discover", r.status === 200 && d && d.resultType === "complete" && Array.isArray(d.supportedVersions) && d.supportedVersions.includes(V) && d.capabilities && d.capabilities.tools,
    `status ${r.status}, versions ${d && JSON.stringify(d.supportedVersions)}, server ${d && d._meta && JSON.stringify(d._meta[SI])}`);
  check("modern: discover is cacheable", d && Number.isInteger(d.ttlMs) && d.ttlMs >= 0 && ["public", "private"].includes(d.cacheScope), `ttlMs ${d && d.ttlMs}, scope ${d && d.cacheScope}`);

  r = await modern("tools/list");
  const l = r.body && r.body.result;
  check("modern: tools/list", r.status === 200 && l && l.resultType === "complete" && Array.isArray(l.tools) && l.tools.length > 10 && l.cacheScope === "private" && Number.isInteger(l.ttlMs),
    `status ${r.status}, ${l && l.tools && l.tools.length} tools, ttlMs ${l && l.ttlMs}, scope ${l && l.cacheScope}`);

  // F9 (Worker 0.38.0): every listed tool carries a same-origin icon, and the icon URL serves an SVG.
  {
    const ic = l && Array.isArray(l.tools) ? l.tools.filter((t) => Array.isArray(t.icons) && t.icons[0] && String(t.icons[0].src).startsWith(`${base}/icons/`)) : [];
    let svgOk = false, src = ic[0] && ic[0].icons[0].src;
    if (src) { try { const ir = await fetch(src); svgOk = ir.ok && /image\/svg\+xml/.test(ir.headers.get("content-type") || "") && /^<svg /.test(await ir.text()); } catch {} }
    check("icons: listed tools carry same-origin icons that serve SVG", !!(l && l.tools && ic.length === l.tools.length && svgOk), `${ic.length}/${l && l.tools && l.tools.length} with icons, svg ${svgOk}`);
  }

  r = await modern("tools/call", { name: "wake_runner", arguments: {} }, "wake_runner");
  check("modern: wake_runner", r.status === 200 && r.body && r.body.result && r.body.result.resultType === "complete", r.body && r.body.result && r.body.result.content && r.body.result.content[0].text);

  for (let t = 0; t < 8; t++) { // the runner may still be starting
    r = await modern("tools/call", { name: "server_info", arguments: {} }, "server_info");
    const txt = r.body && r.body.result && r.body.result.content && r.body.result.content[0] && r.body.result.content[0].text;
    if (!(r.body && r.body.result && r.body.result.isError && /RUNNER_STARTING/.test(String(txt)))) break;
    await new Promise((s) => setTimeout(s, 15000));
  }
  const c = r.body && r.body.result;
  check("modern: tools/call through the runner", r.status === 200 && c && c.resultType === "complete" && !c.isError && Array.isArray(c.content) && c._meta && c._meta[SI],
    `status ${r.status}, isError ${c && c.isError}, ${c && c.content && String(c.content[0] && c.content[0].text).slice(0, 60)}`);

  r = await modern("tools/list", {}, undefined, "1900-01-01");
  check("modern: an unknown (old) version is still served (owner rule 2026-12-14)", r.status === 200 && r.body && r.body.result && Array.isArray(r.body.result.tools), `status ${r.status}`);

  r = await post("tools/list", { _meta: META }, { "mcp-protocol-version": V, "mcp-method": "tools/call" });
  check("modern: header mismatch -> 400 / -32020", r.status === 400 && r.body && r.body.error && r.body.error.code === -32020, `status ${r.status}`);

  r = await modern("tools/call", { name: "server_info", arguments: {} }, `=?base64?${Buffer.from("server_info").toString("base64")}?=`);
  check("modern: base64 Mcp-Name accepted", r.status === 200 && r.body && r.body.result && !r.body.result.isError, `status ${r.status}`);

  r = await modern("ping");
  check("modern: ping -> 404 / -32601", r.status === 404 && r.body && r.body.error && r.body.error.code === -32601, `status ${r.status}`);

  // PR #415: an OFFICIAL tool from a modern client (its _meta names the protocol version) failed with
  // "[id] header ... does not match request [id] ..." (ChatGPT, audit 2026-12-14/15). Other errors only warn.
  {
    const [lo, lr] = (process.env.GITHUB_REPOSITORY || "your-name/github-mcp").split("/");
    r = await modern("tools/call", { name: "list_commits", arguments: { owner: lo, repo: lr, perPage: 1 } }, "list_commits");
    const lc = r.body && r.body.result;
    const lt = String((lc && lc.content && lc.content[0] && lc.content[0].text) || JSON.stringify(r.body && r.body.error)).slice(0, 120);
    const clash = /does not match request|protocolVersion/i.test(lt);
    if (lc && lc.isError && !clash) warn("modern: official tool (list_commits) answered with an error", lt);
    else check("modern: official tool (list_commits) - protocol _meta not forwarded", r.status === 200 && !!lc && !lc.isError, `status ${r.status}, ${lt}`);
  }

  // F2 (Worker 0.36.0): a destructive call from a client with form elicitation is asked first (MRTR). Never confirmed
  // here, so nothing runs: ask -> decline -> CANCELLED_BY_USER; a changed requestState -> -32602.
  {
    const [fo, fr] = (process.env.GITHUB_REPOSITORY || "your-name/github-mcp").split("/");
    const del = { name: "delete_branch", arguments: { owner: fo, repo: fr, branch: `e2e-confirm-never-${Date.now()}` } };
    const withCaps = (extra) => post("tools/call", { ...del, ...extra, _meta: { ...META, "io.modelcontextprotocol/clientCapabilities": { elicitation: {} } } },
      { "mcp-protocol-version": V, "mcp-method": "tools/call", "mcp-name": "delete_branch" });
    r = await withCaps({});
    const a = r.body && r.body.result;
    const at = a && a.content && a.content[0] && a.content[0].text;
    if (a && a.isError && /PERMISSION_DENIED/.test(String(at))) warn("confirm: skipped (this key may not delete branches)", String(at).slice(0, 120));
    else {
      const q = a && a.inputRequests && a.inputRequests.confirm;
      check("confirm: destructive call -> input_required + elicitation form", r.status === 200 && !!(a && a.resultType === "input_required" && q &&
        q.method === "elicitation/create" && q.params.mode === "form" && typeof a.requestState === "string"), `status ${r.status}, ${String(q && q.params && q.params.message).slice(0, 90)}`);
      const rs = a && a.requestState;
      r = await withCaps({ requestState: rs, inputResponses: { confirm: { action: "decline" } } });
      const n = r.body && r.body.result;
      const nt = n && n.content && n.content[0] && n.content[0].text;
      check("confirm: decline -> CANCELLED_BY_USER, nothing run", !!(n && n.isError && /^CANCELLED_BY_USER/.test(String(nt))), String(nt).slice(0, 90));
      r = await withCaps({ requestState: `${String(rs).slice(0, -4)}AAAA`, inputResponses: { confirm: { action: "accept", content: { confirm: true } } } });
      check("confirm: changed requestState -> 400 / -32602", r.status === 400 && !!(r.body && r.body.error && r.body.error.code === -32602), `status ${r.status}`);
    }
  }

  // F1 (Worker 0.37.0, runner caps "tasks"): a long read from a client with the Tasks extension becomes a task; poll it.
  {
    const TX = "io.modelcontextprotocol/tasks";
    check("tasks: discover advertises the extension", !!(d && d.capabilities && d.capabilities.extensions && d.capabilities.extensions[TX]), d && JSON.stringify(d.capabilities));
    const [to, tr] = (process.env.GITHUB_REPOSITORY || "your-name/github-mcp").split("/");
    const tmeta = { ...META, "io.modelcontextprotocol/clientCapabilities": { extensions: { [TX]: {} } } };
    const tpost = (method, params, nm) => post(method, { ...params, _meta: tmeta }, { "mcp-protocol-version": V, "mcp-method": method, "mcp-name": nm });
    r = await tpost("tools/call", { name: "grep_repo", arguments: { owner: to, repo: tr, pattern: "io.modelcontextprotocol/tasks", path_prefix: "worker/src", max_matches: 3 } }, "grep_repo");
    const ct = r.body && r.body.result;
    if (ct && ct.resultType === "complete") warn("tasks: answered directly (runner without caps tasks yet? hand over and re-run)", String(ct.content && ct.content[0] && ct.content[0].text).slice(0, 80));
    else {
      check("tasks: tools/call -> resultType task (working)", r.status === 200 && !!(ct && ct.resultType === "task" && /^[0-9a-f-]{36}$/.test(ct.taskId) && ct.status === "working"),
        `status ${r.status}, ${JSON.stringify(ct || (r.body && r.body.error)).slice(0, 120)}`);
      let g = null;
      for (let i = 0; ct && ct.taskId && i < 40; i++) {
        await new Promise((s) => setTimeout(s, Math.max(1000, Math.min(5000, ct.pollIntervalMs || 3000))));
        r = await tpost("tasks/get", { taskId: ct.taskId }, ct.taskId);
        g = r.body && r.body.result;
        if (!g || g.status !== "working") break;
      }
      const gt = g && g.result && g.result.content && g.result.content[0] && g.result.content[0].text;
      check("tasks: tasks/get -> completed with the grep result", !!(g && g.resultType === "complete" && g.status === "completed" && /tasks\.js/.test(String(gt))),
        `status ${g && g.status}, ${String(gt || JSON.stringify(g && g.error)).slice(0, 100)}`);
      r = await tpost("tasks/get", { taskId: "00000000-0000-4000-8000-000000000000" }, "00000000-0000-4000-8000-000000000000");
      check("tasks: unknown task id -> -32602", !!(r.body && r.body.error && r.body.error.code === -32602), `status ${r.status}`);
    }
  }

  // F4 (Worker 0.41.0): skills extension - discover declares it; every listed SKILL.md read back matches its digest + size.
  {
    const sk = d && d.capabilities && d.capabilities.extensions && d.capabilities.extensions["io.modelcontextprotocol/skills"];
    check("skills: discover declares io.modelcontextprotocol/skills", !!sk, JSON.stringify(sk));
    const sl = await modern("skills/list");
    const slr = sl.body && sl.body.result;
    const sks = slr && slr.skills;
    check("skills: skills/list returns complete, cacheable entries", Array.isArray(sks) && sks.length >= 4 && slr.resultType === "complete" && Number.isInteger(slr.ttlMs) && !!slr.cacheScope,
      `${sks && sks.length} skills: ${sks ? sks.map((s) => s.frontmatter && s.frontmatter.name).join(", ") : JSON.stringify(sl.body).slice(0, 120)}`);
    let verified = 0;
    for (const s of sks || []) {
      const rr = await modern("resources/read", { uri: s.uri }, s.uri);
      const c = rr.body && rr.body.result && rr.body.result.contents && rr.body.result.contents[0];
      if (!c || typeof c.text !== "string" || !Array.isArray(s.resources) || !s.resources[0]) continue;
      const b = Buffer.from(c.text, "utf8");
      if ("sha256:" + createHash("sha256").update(b).digest("hex") === s.resources[0].digest && b.length === s.resources[0].size) verified++;
    }
    check("skills: every SKILL.md read back matches its digest and size", !!sks && sks.length > 0 && verified === sks.length, `${verified}/${sks && sks.length}`);
    const g = await modern("skills/get", { uri: "skill://github-mcp/no-such-skill/SKILL.md" });
    check("skills: skills/get of an unknown uri -> -32602", !!(g.body && g.body.error && g.body.error.code === -32602), JSON.stringify(g.body && g.body.error).slice(0, 120));
  }

  // F3 (Worker 0.39.0, runner caps "files"): files extension. Nothing is committed: the upload is stored on the runner
  // but the call is never retried, so it idles out (UPLOAD_IDLE_MS).
  {
    const FX = "io.modelcontextprotocol/files";
    const fs0 = d && d.capabilities && d.capabilities.extensions && d.capabilities.extensions[FX];
    check("files: discover advertises upload + maxInlineBytes", !!(fs0 && fs0.upload && fs0.maxInlineBytes > 0), JSON.stringify(fs0 || null));
    const [fo, fr] = (process.env.GITHUB_REPOSITORY || "your-name/github-mcp").split("/");
    const fpost = (fcaps, method, params, nm) => post(method, { ...params, _meta: { ...META, "io.modelcontextprotocol/clientCapabilities": { extensions: { [FX]: fcaps } } } },
      { "mcp-protocol-version": V, "mcp-method": method, ...(nm ? { "mcp-name": nm } : {}) });
    r = await fpost({ upload: {}, download: {} }, "tools/list", {});
    const wb = r.body && r.body.result && Array.isArray(r.body.result.tools) ? r.body.result.tools.find((t) => t.name === "write_binary") : null;
    const fp = wb && wb.inputSchema && wb.inputSchema.properties && wb.inputSchema.properties.file;
    if (!wb) warn("files: write_binary not listed directly on this connection", "schema check skipped");
    else check("files: write_binary has the x-mcp-file argument", !!(fp && fp["x-mcp-file"] && fp["x-mcp-file"].maxSize > 0), JSON.stringify(fp || null).slice(0, 120));
    r = await fpost({ download: {} }, "tools/call", { name: "read_file_any_size", arguments: { owner: fo, repo: fr, path: "README.md", length: 10 } }, "read_file_any_size");
    const dl = r.body && r.body.result && r.body.result._meta && r.body.result._meta[FX] && r.body.result._meta[FX].downloads;
    if (!dl) warn("files: no download target (runner without caps files yet? hand over and re-run)", JSON.stringify(r.body && (r.body.result || r.body.error)).slice(0, 100));
    else {
      const t = dl[0];
      const inContent = JSON.stringify(r.body.result.content).includes("/files/d/");
      const g = await fetch(`${base}/mcp${t.path}`, { headers: { authorization: `Bearer ${key}` } });
      const bytes = Buffer.from(await g.arrayBuffer());
      const { createHash } = await import("node:crypto");
      const sum = createHash("sha256").update(bytes).digest("base64url");
      check("files: download target serves the exact bytes (digest + size)", g.status === 200 && bytes.length === t.size && t.digest && sum === t.digest.value && !inContent,
        `status ${g.status}, ${bytes.length}/${t.size} bytes, digest ${t.digest && sum === t.digest.value}, target in content ${inContent}`);
      const g2 = await fetch(`${base}/mcp${t.path}`);
      check("files: download target without the key -> 401", g2.status === 401, `status ${g2.status}`);
    }
    const fileArg = (data) => ({ id: "e2e", name: "e2e-f3.bin", mimeType: "application/octet-stream", size: 4, ...(data ? { data } : {}) });
    const wargs = { owner: fo, repo: fr, branch: "e2e-test", path: "e2e/f3-never-written.bin", message: "e2e F3 (never committed)", file: fileArg() };
    r = await fpost({ download: {} }, "tools/call", { name: "write_binary", arguments: wargs }, "write_binary");
    check("files: no data + client without upload -> -32021", !!(r.body && r.body.error && r.body.error.code === -32021), `status ${r.status}, ${JSON.stringify(r.body && (r.body.error || r.body.result)).slice(0, 100)}`);
    r = await fpost({ upload: {} }, "tools/call", { name: "write_binary", arguments: wargs }, "write_binary");
    const ur = r.body && r.body.result;
    if (ur && ur.isError && /inline/.test(JSON.stringify(ur.content))) warn("files: out-of-band upload unavailable (runner without caps files yet?)", String(ur.content[0].text).slice(0, 80));
    else {
      const u = ur && Array.isArray(ur.uploads) ? ur.uploads[0] : null;
      check("files: no data -> upload_required with a PUT target", !!(ur && ur.resultType === "upload_required" && u && u.method === "PUT" && /^\/files\/u\//.test(u.path) && typeof ur.requestState === "string"),
        JSON.stringify(ur || (r.body && r.body.error)).slice(0, 120));
      if (u) {
        const bad = await fetch(`${base}/mcp${u.path}`, { method: "PUT", headers: { authorization: `Bearer ${key}`, "content-type": "application/octet-stream" }, body: Buffer.from("toolong") });
        check("files: PUT with the wrong size -> 400", bad.status === 400, `status ${bad.status}`);
        const ok = await fetch(`${base}/mcp${u.path}`, { method: "PUT", headers: { authorization: `Bearer ${key}`, "content-type": "application/octet-stream" }, body: Buffer.from("test") });
        const ob = await ok.json().catch(() => null);
        check("files: PUT the bytes -> 201 (stored, not committed)", ok.status === 201 && !!(ob && ob.size === 4), `status ${ok.status}, ${JSON.stringify(ob).slice(0, 100)}`);
        const again = await fetch(`${base}/mcp${u.path}`, { method: "PUT", headers: { authorization: `Bearer ${key}` }, body: Buffer.from("test") });
        check("files: second PUT to the same target -> 409", again.status === 409, `status ${again.status}`);
        r = await fpost({ upload: {} }, "tools/call", { name: "write_binary", arguments: { ...wargs, path: "e2e/other.bin" }, requestState: ur.requestState }, "write_binary");
        check("files: requestState with changed arguments -> -32602", !!(r.body && r.body.error && r.body.error.code === -32602), `status ${r.status}`);
      }
    }
  }

  // prompts (Worker 0.12.0, #83 P2): served by the Worker alone; discover + initialize advertise them.
  check("prompts: discover advertises prompts", !!(d && d.capabilities && d.capabilities.prompts), d && JSON.stringify(d.capabilities));
  r = await modern("prompts/list");
  const pls = r.body && r.body.result;
  const pnames = pls && Array.isArray(pls.prompts) ? pls.prompts.map((p) => p.name) : [];
  check("prompts: modern prompts/list", r.status === 200 && pls && pls.resultType === "complete" && ["review_pr", "triage_ci", "repo_tour", "safe_edit"].every((n) => pnames.includes(n)),
    `status ${r.status}, ${pnames.join(",")}`);
  r = await modern("prompts/get", { name: "triage_ci", arguments: { owner: "o", repo: "r", ref: "#12" } }, "triage_ci");
  const pg = r.body && r.body.result;
  const pgt = pg && pg.messages && pg.messages[0] && pg.messages[0].content && pg.messages[0].content.text;
  check("prompts: modern prompts/get builds the text", r.status === 200 && /wait_for_checks \{owner:"o", repo:"r", pull_number:12\}/.test(String(pgt)), String(pgt).slice(0, 100));
  r = await post("prompts/get", { name: "review_pr", arguments: { owner: "o", repo: "r" } }, { "mcp-protocol-version": "2025-06-18" });
  check("prompts: missing argument -> -32602", !!(r.body && r.body.error && r.body.error.code === -32602 && /pull_number/.test(r.body.error.message)), r.body && r.body.error && r.body.error.message);

  // images (runner 0.41.0, #105): as=image -> JSON facts without base64 + an MCP image item with the exact bytes.
  {
    const [io, ir] = (process.env.GITHUB_REPOSITORY || "your-name/github-mcp").split("/");
    r = await post("tools/call", { name: "read_file_any_size", arguments: { owner: io, repo: ir, path: "runner/test/fixtures/pixel.png", as: "image" } },
      { "mcp-protocol-version": "2025-06-18" });
    const items = (r.body && r.body.result && r.body.result.content) || [];
    const im = items.find((c) => c && c.type === "image");
    let facts = null; try { facts = JSON.parse(items[0].text); } catch {}
    const bytes = im ? Buffer.from(im.data, "base64") : Buffer.alloc(0);
    const sha = (await import("node:crypto")).createHash("sha256").update(bytes).digest("hex");
    check("images: as=image returns an exact MCP image item", !!(im && im.mimeType === "image/png" && facts && facts.image &&
      !facts.content_base64 && sha === facts.sha256 && bytes.length === facts.size),
      im ? `${im.mimeType} ${bytes.length} B, sha256 ${sha === (facts && facts.sha256) ? "equal" : "DIFFERENT"}` : JSON.stringify(items.map((c) => c && c.type)));
  }

  // legacy (unchanged)
  r = await post("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e-protocol", version: "1" } }, {});
  const i = r.body && r.body.result;
  check("legacy: initialize", r.status === 200 && i && i.protocolVersion === "2025-06-18" && i.resultType === undefined, `server ${i && JSON.stringify(i.serverInfo)}`);
  check("legacy: initialize advertises prompts", !!(i && i.capabilities && i.capabilities.prompts), i && JSON.stringify(i.capabilities));

  // resources (Worker 0.13.0, #83 P2): github://owner/repo/path = read_file_any_size through the normal tool path.
  {
    const L0 = { "mcp-protocol-version": "2025-06-18" };
    const [ro, rr] = (process.env.GITHUB_REPOSITORY || "your-name/github-mcp").split("/");
    check("resources: initialize advertises resources", !!(i && i.capabilities && i.capabilities.resources), "");
    r = await post("resources/templates/list", {}, L0);
    const tl = r.body && r.body.result && r.body.result.resourceTemplates;
    check("resources: templates/list", Array.isArray(tl) && tl.some((t) => t.uriTemplate === "github://{owner}/{repo}/{+path}"), JSON.stringify(tl && tl.map((t) => t.uriTemplate)));
    const uri = `github://${ro}/${rr}/worker/package.json?ref=main`;
    r = await post("resources/read", { uri }, L0);
    const rc = r.body && r.body.result && r.body.result.contents && r.body.result.contents[0];
    let pk = null; try { pk = JSON.parse(rc.text); } catch {}
    const fm = r.body && r.body.result && r.body.result._meta && r.body.result._meta["custom-github-mcp/file"];
    check("resources: read a repo file", !!(rc && rc.uri === uri && pk && typeof pk.name === "string" && fm && /^[0-9a-f]{40}$/.test(String(fm.git_blob_sha))),
      rc ? `${rc.mimeType}, ${rc.text && rc.text.length} chars, blob ${fm && fm.git_blob_sha}` : JSON.stringify(r.body && r.body.error).slice(0, 120));
    r = await modern("resources/read", { uri }, uri);
    check("resources: modern read", r.status === 200 && !!(r.body && r.body.result && r.body.result.resultType === "complete" && r.body.result.contents[0].text === (rc && rc.text)), `status ${r.status}`);
    r = await post("resources/read", { uri: `github://${ro}/${rr}/no/such/file-${Date.now()}.txt` }, L0);
    check("resources: missing file -> -32002", !!(r.body && r.body.error && r.body.error.code === -32002), JSON.stringify(r.body && r.body.error).slice(0, 140));
    r = await post("resources/read", { uri: `github://${ro}/${rr}/a/../b` }, L0);
    check("resources: bad uri -> -32602", !!(r.body && r.body.error && r.body.error.code === -32602), r.body && r.body.error && r.body.error.message);
    // runner 0.38.0: a file over the inline limit comes back with a resource_link item; reading that link must give
    // exactly the bytes the tool reported (slice sha256) - the runner's link builder and the Worker's parser agree.
    const { createHash } = await import("node:crypto");
    r = await post("tools/call", { name: "read_file_any_size", arguments: { owner: ro, repo: rr, path: "runner/aggregator.mjs", ref: "main" } }, L0);
    const items = (r.body && r.body.result && r.body.result.content) || [];
    const rl = items.find((c) => c && c.type === "resource_link");
    let facts = null; try { facts = JSON.parse(items[0].text); } catch {}
    check("resources: big read returns a resource_link item", !!(rl && /^github:\/\//.test(rl.uri) && facts && !facts.text && rl.size === Math.min(200000, facts.size)),
      rl ? `${rl.uri.slice(0, 90)} (${rl.size} B)` : JSON.stringify(items.map((c) => c && c.type)));
    if (rl) {
      r = await post("resources/read", { uri: rl.uri }, L0);
      const back = r.body && r.body.result && r.body.result.contents && r.body.result.contents[0];
      const got = back && typeof back.text === "string" ? createHash("sha256").update(Buffer.from(back.text, "utf8")).digest("hex") : null;
      check("resources: the link reads back the same bytes", !!(got && facts && facts.slice && got === facts.slice.sha256),
        got ? `sha256 ${got.slice(0, 12)} vs ${facts && facts.slice && String(facts.slice.sha256).slice(0, 12)}` : JSON.stringify(r.body && r.body.error).slice(0, 140));
    }
    // completions (Worker 0.14.0, #83 P2): owner / repo suggestions from one github_api listing, filtered per connection.
    check("completions: initialize advertises completions", !!(i && i.capabilities && i.capabilities.completions), "");
    r = await post("completion/complete", { ref: { type: "ref/prompt", name: "repo_tour" }, argument: { name: "repo", value: rr.slice(0, 6) }, context: { arguments: { owner: ro } } }, L0);
    const cv = r.body && r.body.result && r.body.result.completion;
    check("completions: repo of a prompt", !!(cv && Array.isArray(cv.values) && cv.values.includes(rr) && cv.values.every((v) => v.toLowerCase().includes(rr.slice(0, 6).toLowerCase()))),
      JSON.stringify(cv || (r.body && r.body.error)).slice(0, 140));
    r = await modern("completion/complete", { ref: { type: "ref/resource", uri: "github://{owner}/{repo}/{+path}" }, argument: { name: "owner", value: ro.slice(0, 3) } });
    const co = r.body && r.body.result;
    check("completions: modern, owner of the resource template", r.status === 200 && !!(co && co.resultType === "complete" && co.completion && co.completion.values.includes(ro)),
      `status ${r.status} ${JSON.stringify(co && co.completion).slice(0, 100)}`);
    r = await post("completion/complete", { ref: { type: "ref/prompt", name: "no_such_prompt" }, argument: { name: "owner", value: "" } }, L0);
    check("completions: unknown prompt -> -32602", !!(r.body && r.body.error && r.body.error.code === -32602), r.body && r.body.error && r.body.error.message);
  }

  r = await post("tools/list", {}, { "mcp-protocol-version": "2025-06-18" });
  const ll = r.body && r.body.result;
  check("legacy: tools/list unchanged", r.status === 200 && ll && Array.isArray(ll.tools) && ll.ttlMs === undefined && ll.resultType === undefined, `${ll && ll.tools && ll.tools.length} tools`);

  r = await post("tools/call", { name: "server_info", arguments: {} }, { "mcp-protocol-version": "2025-06-18" });
  check("legacy: tools/call", r.status === 200 && r.body && r.body.result && !r.body.result.isError, `status ${r.status}`);

  // Origin check (Worker 0.5.5+): a foreign browser Origin is refused before the key; the Worker's own is fine.
  r = await post("tools/list", {}, { "mcp-protocol-version": "2025-06-18", origin: "https://not-allowed.invalid" });
  check("origin: foreign Origin -> 403 / -32600", r.status === 403 && r.body && r.body.error && r.body.error.code === -32600, `status ${r.status}`);
  r = await post("tools/list", {}, { "mcp-protocol-version": "2025-06-18", origin: new URL(base).origin });
  check("origin: own Origin allowed", r.status === 200 && r.body && r.body.result && Array.isArray(r.body.result.tools), `status ${r.status}`);

  // Auto-paging (runner 0.9.2): schema advertises all_pages; one call = whole pages up to max_items; next is exact.
  const L = { "mcp-protocol-version": "2025-06-18" };
  const textJson = (x) => { try { return JSON.parse(x.body.result.content[0].text); } catch { return null; } };
  r = await post("tools/list", {}, L);
  let lc = r.body && r.body.result && r.body.result.tools.find((t) => t.name === "list_commits");
  if (!lc) { // prefix / compact listing (#102): not listed directly, so read its schema through the prefix tool
    r = await post("tools/call", { name: "github", arguments: { schema: ["list_commits"] } }, L);
    const s = textJson(r);
    lc = s && s.tools && s.tools[0];
  }
  check("paging: list_commits advertises all_pages + max_items", !!(lc && lc.inputSchema.properties.all_pages && lc.inputSchema.properties.max_items), lc ? "found" : "list_commits missing");
  const repo = (process.env.GITHUB_REPOSITORY || "your-name/github-mcp").split("/");
  r = await post("tools/call", { name: "list_commits", arguments: { owner: repo[0], repo: repo[1], perPage: 10, all_pages: true, max_items: 25 } }, L);
  const m = textJson(r);
  const ap = m && m._auto_paging;
  const shas = m && Array.isArray(m.items) ? m.items.map((c) => c.sha) : [];
  // Normally 3 whole pages stopped by max_items (next = page 4). Long squash-merge messages can make the pager stop
  // earlier on the reply budget (MCP_OUTPUT_MAX_CHARS); that is fine as long as it stops on a whole page and `next`
  // is exact (the github_api check below accepts the same situation).
  const last = ap && ap.pages;
  const wholeOk = !!(ap && Number.isInteger(last) && last >= 1 && last <= 3 && shas.length === last * 10 && new Set(shas).size === shas.length
    && (last === 3 ? ap.stopped_by === "max_items" : ap.stopped_by === "reply_budget")
    && ap.next && ap.next.page === last + 1 && ap.next.perPage === 10);
  check(`paging: all_pages merged whole pages (3, or fewer on the reply budget)`, wholeOk,
    `pages ${last}, items ${shas.length}, stopped ${ap && ap.stopped_by}, next ${ap && JSON.stringify(ap.next)}`);
  r = await post("tools/call", { name: "list_commits", arguments: { owner: repo[0], repo: repo[1], perPage: 10, page: last || 3 } }, L);
  const p3 = textJson(r);
  r = await post("tools/call", { name: "list_commits", arguments: { owner: repo[0], repo: repo[1], ...(ap && ap.next ? ap.next : { page: 4, perPage: 10 }) } }, L);
  const p4 = textJson(r);
  check("paging: merged tail = last page; next = the page after it (no gap, no overlap)", !!(Array.isArray(p3) && Array.isArray(p4) && p4.length > 0 &&
    shas.slice(((last || 3) - 1) * 10).join() === p3.map((c) => c.sha).join() && !shas.includes(p4[0].sha)), `last ${last}, tail ${p3 && p3.length}, next ${p4 && p4.length}`);

  // fields projection (runner 0.9.3): only the chosen keys per item (+ path); unknown names refused.
  r = await post("tools/call", { name: "list_files", arguments: { owner: repo[0], repo: repo[1], path: ".github/workflows", recursive: false, fields: ["size"] } }, L);
  const lf = textJson(r);
  const keysOk = lf && Array.isArray(lf.files) && lf.files.length > 0 && lf.files.every((f) => Object.keys(f).sort().join() === "path,size");
  check("fields: list_files fields [size] -> only path + size", !!(keysOk && lf.count === lf.files.length), `${lf && lf.files && lf.files.length} files, keys ${lf && lf.files && lf.files[0] && Object.keys(lf.files[0]).join("+")}`);
  r = await post("tools/call", { name: "list_files", arguments: { owner: repo[0], repo: repo[1], fields: ["sha256"] } }, L);
  const ft = r.body && r.body.result && r.body.result.content && r.body.result.content[0] && r.body.result.content[0].text;
  check("fields: unknown name refused with the allowed list", !!(r.body && r.body.result && r.body.result.isError && /unknown field.*allowed: path/.test(String(ft))), String(ft).slice(0, 100));

  // verbosity (runner 0.9.4): lean drops API links, nested users -> login; same commits, much smaller.
  const ca = { owner: repo[0], repo: repo[1], perPage: 5 };
  r = await post("tools/call", { name: "list_commits", arguments: { ...ca, verbosity: "full" } }, L);
  const fullTxt = r.body && r.body.result && r.body.result.content && r.body.result.content[0].text;
  r = await post("tools/call", { name: "list_commits", arguments: { ...ca, verbosity: "lean" } }, L);
  const leanTxt = r.body && r.body.result && r.body.result.content && r.body.result.content[0].text;
  let fv = null, lv = null; try { fv = JSON.parse(fullTxt); lv = JSON.parse(leanTxt); } catch {}
  const sameShas = Array.isArray(fv) && Array.isArray(lv) && fv.length === lv.length && fv.every((c, i) => c.sha === lv[i].sha);
  const noApi = typeof leanTxt === "string" && !/https:\/\/api\.github\.com\//.test(leanTxt);
  check("verbosity: lean = same commits, no API links, smaller", !!(sameShas && noApi && leanTxt.length < fullTxt.length),
    `full ${fullTxt && fullTxt.length} chars, lean ${leanTxt && leanTxt.length} chars, api links left ${!noApi}`);
  r = await post("tools/call", { name: "list_commits", arguments: { ...ca, verbosity: "huge" } }, L);
  check("verbosity: bad value refused", !!(r.body && r.body.result && r.body.result.isError && /verbosity must be one of/.test(String(r.body.result.content[0].text))), "");

  // github_api (runner 0.10.0): any REST / GraphQL call; owner and path guards; whole-page auto paging.
  const apiText = (x) => String(x && x.body && x.body.result && x.body.result.content && x.body.result.content[0] && x.body.result.content[0].text);
  r = await post("tools/call", { name: "github_api", arguments: { path: `/repos/${repo[0]}/${repo[1]}/commits`, query: { per_page: 5 } } }, L);
  const ga = textJson(r);
  const gaShas = ga && Array.isArray(ga.data) ? ga.data.map((c) => c.sha) : [];
  check("github_api: REST GET = same commits as list_commits", !!(ga && ga.status === 200 && Array.isArray(fv) && gaShas.join() === fv.map((c) => c.sha).join()),
    `status ${ga && ga.status}, ${gaShas.length} commits`);
  r = await post("tools/call", { name: "github_api", arguments: { graphql: "query { viewer { login } }" } }, L);
  const gq = textJson(r);
  check("github_api: GraphQL query", !!(gq && gq.data && gq.data.viewer && typeof gq.data.viewer.login === "string" && gq.graphql === "query"), gq && gq.data && gq.data.viewer ? "viewer ok" : apiText(r).slice(0, 120));
  r = await post("tools/call", { name: "github_api", arguments: { path: "/repos/octocat/Hello-World" } }, L);
  check("github_api: foreign owner refused", !!(r.body && r.body.result && r.body.result.isError && /not allowed/.test(apiText(r))), apiText(r).slice(0, 120));
  r = await post("tools/call", { name: "github_api", arguments: { path: `/repos/${repo[0]}/${repo[1]}/../x` } }, L);
  check("github_api: path traversal refused", !!((r.body && r.body.result && r.body.result.isError) || (r.body && r.body.error)), apiText(r).slice(0, 120));
  r = await post("tools/call", { name: "github_api", arguments: { path: `/repos/${repo[0]}/${repo[1]}/commits`, query: { per_page: 10 }, all_pages: true, max_items: 25, verbosity: "lean" } }, L);
  const gp = textJson(r);
  const gpa = gp && gp._auto_paging;
  // The reply budget (MCP_OUTPUT_MAX_CHARS, default 100000) may trim the merged list when the commits are big
  // (long squash-merge messages): _auto_paging still reports all 30 fetched items and _output_trimmed says so.
  const gpTrimmed = !!(gp && gp._output_trimmed);
  const gpShown = gp && Array.isArray(gp.data) ? gp.data.length : -1;
  check("github_api: all_pages whole pages + lean", !!(gpa && gpa.pages === 3 && gpa.items === 30 && gpa.next_page === 4
      && (gpShown === 30 || (gpTrimmed && gpShown > 0 && gpShown < 30))
      && !/https:\/\/api\.github\.com\//.test(JSON.stringify(gp.data))),
    `pages ${gpa && gpa.pages}, fetched ${gpa && gpa.items}, shown ${gpShown}${gpTrimmed ? " (reply budget trimmed)" : ""}, next ${gpa && gpa.next_page}`);

  // compact listing dispatchers (Worker 0.5.8, #93): work in every listing mode.
  r = await post("tools/call", { name: "github_tools", arguments: { query: "workflow job logs" } }, L);
  const gt = textJson(r);
  check("listing: github_tools finds get_job_logs", !!(gt && Array.isArray(gt.tools) && gt.tools.some((t) => t.name === "get_job_logs")), `${gt && gt.total} hits`);
  r = await post("tools/call", { name: "github_tools", arguments: { names: ["gh_run"] } }, L);
  const gs = textJson(r);
  check("listing: github_tools returns a full schema", !!(gs && gs.tools && gs.tools[0] && gs.tools[0].inputSchema && gs.tools[0].inputSchema.properties.args), "");
  r = await post("tools/call", { name: "github_call", arguments: { name: "server_info", arguments: {} } }, L);
  const gc = textJson(r);
  check("listing: github_call runs the inner tool", !!(gc && gc.server === "custom-github-mcp"), gc ? gc.runner_version : apiText(r).slice(0, 120));
  r = await post("tools/call", { name: "github_call", arguments: { name: "github_call", arguments: {} } }, L);
  check("listing: github_call refuses nesting", !!(r.body && r.body.result && r.body.result.isError && /^github_call: /.test(apiText(r))), apiText(r).slice(0, 80));

  // prefix listing (Worker 0.7.0, #102): the default. One `github` tool fronts every generic tool / API / gh / git.
  r = await post("tools/list", {}, L);
  const pl = r.body && r.body.result && Array.isArray(r.body.result.tools) ? r.body.result.tools.map((t) => t.name) : [];
  const mode = pl.includes("github") ? "prefix" : pl.includes("github_call") ? "compact" : "full";
  check(`listing: tools/list shape (${mode})`, mode === "prefix" ? (pl.length <= 60 && pl.includes("commit_files") && !pl.includes("get_file_contents") && !pl.includes("github_api"))
    : mode === "compact" ? pl.length <= 40 : pl.length > 100, `${pl.length} tools listed`);
  r = await post("tools/call", { name: "github", arguments: { find: "workflow job logs" } }, L);
  const pf = textJson(r);
  check("prefix: github {find}", !!(pf && Array.isArray(pf.tools) && pf.tools.some((t) => t.name === "get_job_logs")), `${pf && pf.total} hits`);
  r = await post("tools/call", { name: "github", arguments: { schema: ["gh_run"] } }, L);
  const ps = textJson(r);
  check("prefix: github {schema}", !!(ps && ps.tools && ps.tools[0] && ps.tools[0].inputSchema && ps.tools[0].inputSchema.properties.args), "");
  r = await post("tools/call", { name: "github", arguments: { tool: "server_info", arguments: {} } }, L);
  const pt = textJson(r);
  check("prefix: github {tool} runs the inner tool", !!(pt && pt.server === "custom-github-mcp"), pt ? pt.runner_version : apiText(r).slice(0, 120));
  r = await post("tools/call", { name: "github", arguments: { tool: "list_commits", arguments: { ...ca, perPage: 5 } } }, L);
  const pc = textJson(r);
  check("prefix: github {tool} = official tool", Array.isArray(pc) ? pc.length === 5 : !!(pc && JSON.stringify(pc).includes("sha")), apiText(r).slice(0, 80));
  r = await post("tools/call", { name: "github", arguments: { api: { path: `/repos/${repo[0]}/${repo[1]}/commits`, query: { per_page: 5 } } } }, L);
  const pa = textJson(r);
  check("prefix: github {api} = github_api", !!(pa && pa.status === 200 && Array.isArray(pa.data) && pa.data.map((c) => c.sha).join() === gaShas.join()), `status ${pa && pa.status}`);
  r = await post("tools/call", { name: "github", arguments: { api: { path: "/repos/octocat/Hello-World" } } }, L);
  check("prefix: github {api} keeps github_api's owner guard", !!(r.body && r.body.result && r.body.result.isError && /not allowed/.test(apiText(r))), apiText(r).slice(0, 120));
  r = await post("tools/call", { name: "github", arguments: { tool: "server_info", api: {} } }, L);
  check("prefix: github refuses two modes", !!(r.body && r.body.result && r.body.result.isError && /^github: give exactly one/.test(apiText(r))), apiText(r).slice(0, 80));

  // #151 follow-up: has GitHub changed its official tool list since docs/commands/official-tools.json was taken?
  // A warning only (GitHub ships tools on its own schedule); refresh with scripts/snapshot-official-tools.mjs.
  try {
    const { readFileSync } = await import("node:fs");
    const { ownToolNames, officialDrift } = await import("../scripts/snapshot-official-tools.mjs");
    const snap = JSON.parse(readFileSync(new URL("../docs/commands/official-tools.json", import.meta.url), "utf8"));
    r = await post("tools/call", { name: "github", arguments: { find: "a", limit: 200 } }, L);
    const all = textJson(r);
    const live = all && Array.isArray(all.tools) ? all.tools.map((t) => t.name) : [];
    if (live.length < 50) warn("official tools: drift check skipped", `github {find} listed ${live.length} tools`);
    else {
      const d = officialDrift(snap.tools.map((t) => t.name), live, await ownToolNames());
      if (d.added.length || d.removed.length) warn(`official tools changed since the docs snapshot ${snap.snapshot_date}`,
        `added: ${d.added.join(", ") || "-"}; gone: ${d.removed.join(", ") || "-"} (refresh: scripts/snapshot-official-tools.mjs + gen-commands-doc.mjs)`);
      else check("official tools match the docs snapshot", true, `${snap.count} tools, snapshot ${snap.snapshot_date}`);
    }
  } catch (e) { warn("official tools: drift check skipped", e && e.message); }

  // #79 part 4 (Worker 0.8.0): request size cap MCP_MAX_BODY_MB (default 2 MB) and github calls forwarded unchanged.
  // Read-only: the big calls are refused before anything runs; the 1.5 MB one only runs server_info.
  const capMb = 2;
  const big = (id, mb, inner) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "github",
    arguments: inner(Math.floor(mb * 1048576)) } });
  const rawPost = async (bodyText, stream) => {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}`, "mcp-protocol-version": "2025-06-18", "x-mcp-test": "1" };
    let body = bodyText, extra = {};
    if (stream) {
      const bytes = new TextEncoder().encode(bodyText);
      let at = 0;
      body = new ReadableStream({ pull(c) { if (at >= bytes.length) return c.close(); c.enqueue(bytes.slice(at, at + 65536)); at += 65536; } });
      extra = { duplex: "half" };
    }
    const r = await fetch(`${base}/mcp`, { method: "POST", headers, body, ...extra });
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch {}
    return { status: r.status, j, text };
  };
  const tooBig = (n) => (pad) => ({ tool: "upload_chunk", arguments: { seq: 0, data_base64: "A".repeat(pad) } });
  let b = await rawPost(big(9001, 3, tooBig()), false);
  let bt = b.j && b.j.result && b.j.result.content && b.j.result.content[0] ? b.j.result.content[0].text : b.text.slice(0, 160);
  check("size cap: 3 MB call refused before reading (tool error, own id)", b.status === 200 && b.j && b.j.id === 9001 && b.j.result.isError && /^REQUEST_TOO_LARGE: this call is 3\.0 MB; this server accepts up to 2 MB/.test(bt), bt.slice(0, 120));
  b = await rawPost(big(9002, 3, tooBig()), true);
  bt = b.j && b.j.result && b.j.result.content && b.j.result.content[0] ? b.j.result.content[0].text : b.text.slice(0, 160);
  // Live 2026-12-02 (run 46868594998): Cloudflare's edge took the whole chunked upload and handed the Worker a
  // Content-Length anyway, so the cheap pre-read check refused it ("3.0 MB"). The streaming counter ("more than 2 MB")
  // stays as the fallback for platforms that pass chunked bodies through; either refusal is correct.
  check("size cap: 3 MB streamed call (no Content-Length) refused", b.j && b.j.id === 9002 && /^REQUEST_TOO_LARGE: this call is (more than 2 MB|3\.0 MB)/.test(bt), `status ${b.status}: ${bt.slice(0, 100)}`);
  // Since runner 0.36/0.37 (strict args) server_info refuses the undeclared pad argument by name - that refusal can only
  // come from the runner after it received, unwrapped and parsed the whole 1.5 MB call, so it is the exact proof wanted.
  b = await rawPost(big(9003, 1.5, (pad) => ({ tool: "server_info", arguments: { pad_e2e: "A".repeat(pad) } })), false);
  bt = b.j && b.j.result && b.j.result.content && b.j.result.content[0] ? b.j.result.content[0].text : b.text.slice(0, 160);
  check(`size cap: 1.5 MB github {tool} call passes (< ${capMb} MB, within Worker CPU) and the runner unwraps it`, b.status === 200 && b.j && b.j.id === 9003 && !/REQUEST_TOO_LARGE/.test(bt) && /unknown argument\(s\) pad_e2e/.test(bt), `status ${b.status}: ${bt.slice(0, 100)}`);
} catch (e) {
  check("run", false, e && e.message);
}

mkdirSync("e2e", { recursive: true });
writeFileSync("e2e/protocol-result.md", `### custom GitHub MCP - dual-era protocol check\n\n| result | check | detail |\n|---|---|---|\n${rows.join("\n")}\n\n${failed ? `**${failed} failed**` : "All passed."}${warned ? ` ${warned} warning(s).` : ""}\n`);
process.exit(failed ? 1 : 0);
