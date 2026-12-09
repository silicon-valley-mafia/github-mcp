// custom GitHub MCP Worker - "Web chat users" on the admin page (owner 2026-12-09 17:19 IST: "adding webchat users
// from the admin page itself, adding users and configuring their agents").
// The users of agent-webchat live in the web chat's config repo (config/people.json). Only the web chat Worker can
// make an access code (it holds OWNER_PEPPER for the code hash), so this page does not edit that file itself: it calls
// the web chat Worker's POST /people (list / save / remove) with the web chat OWNER access code - the same API the
// web chat's own people.html uses. The owner types that code once ("Connect"); it is kept in KV "webchat_link",
// encrypted with AES-GCM (key derived from RUNNER_KEY, like the extra tokens), and is never sent back to the page.
// Where the web chat is (deploy-time, all optional; nothing set = the section says "not set up"):
//   WEBCHAT binding  service binding to the web chat Worker (deploy.yml adds it when the repo variable
//                    WEBCHAT_SERVICE names the Worker). Needed on workers.dev: one Worker can't fetch another
//                    *.workers.dev Worker of the same account over the internet.
//   WEBCHAT_URL      https://... of the web chat Worker (used when there is no binding)
//   WEBCHAT_ORIGIN   the web chat page origin its Worker accepts (sent as Origin), e.g. https://<user>.github.io
//   WEBCHAT_PAGE     the chat page address, only for the invite text
import { sealToken, openToken } from "./extra-tokens.js";

export const WEBCHAT_KV = "webchat_link";
// The three addresses can also be set on the admin page (KV "webchat_cfg"); a deploy-time variable wins.
export const WEBCHAT_CFG_KV = "webchat_cfg";
const HTTPS_ORIGIN_RE = /^https:\/\/[a-z0-9.-]+(:\d+)?$/i;
const HTTPS_URL_RE = /^https:\/\/[^\s"'<>]+$/i;

/** env with WEBCHAT_URL / WEBCHAT_ORIGIN / WEBCHAT_PAGE filled from the page-saved settings where the deploy set none. */
export function withSaved(env, saved) {
  const s = saved && typeof saved === "object" ? saved : {};
  return { ...env, WEBCHAT_URL: env.WEBCHAT_URL || s.url || "", WEBCHAT_ORIGIN: env.WEBCHAT_ORIGIN || s.origin || "", WEBCHAT_PAGE: env.WEBCHAT_PAGE || s.page || "" };
}

/** Pure: validate the page's settings -> {cfg} | {error}. Empty fields are allowed (= not set). */
export function cleanCfg(b) {
  const trim = (v) => String(v || "").trim().replace(/\/+$/, "");
  const cfg = { url: trim(b && b.url), origin: trim(b && b.origin), page: String((b && b.page) || "").trim() };
  if (cfg.url && !HTTPS_ORIGIN_RE.test(cfg.url)) return { error: "bad_url", detail: "the web chat Worker address: https://name.example.workers.dev (no path)" };
  if (cfg.origin && !HTTPS_ORIGIN_RE.test(cfg.origin)) return { error: "bad_origin", detail: "the chat page origin: https://user.github.io (no path)" };
  if (cfg.page && !HTTPS_URL_RE.test(cfg.page)) return { error: "bad_page", detail: "the chat page address: https://..." };
  return { cfg };
}
const CODE_RE = /^[\x21-\x7e]{8,200}$/;

export function webchatTarget(env) {
  if (env.WEBCHAT && typeof env.WEBCHAT.fetch === "function") return { via: "binding", base: "https://webchat.internal" };
  const url = String(env.WEBCHAT_URL || "").trim().replace(/\/+$/, "");
  if (/^https:\/\/[^/\s]+$/.test(url)) return { via: "url", base: url };
  return null;
}

/** POST {body} to the web chat Worker's /people as the given code. -> {status, ...answer} */
export async function callPeople(env, code, body, fetchImpl = fetch) {
  const t = webchatTarget(env);
  if (!t) return { status: 0, error: "webchat_not_configured" };
  const headers = { "content-type": "application/json", "x-access-code": code };
  const origin = String(env.WEBCHAT_ORIGIN || "").trim().replace(/\/+$/, "");
  if (origin) headers.origin = origin;
  const init = { method: "POST", headers, body: JSON.stringify(body) };
  let r;
  try {
    r = t.via === "binding" ? await env.WEBCHAT.fetch(t.base + "/people", init) : await fetchImpl(t.base + "/people", init);
  } catch (e) {
    return { status: 0, error: "webchat_unreachable" };
  }
  let d = {};
  try { d = (await r.json()) || {}; } catch (e) { d = {}; }
  if (!d || typeof d !== "object" || Array.isArray(d)) d = {};
  return { ...d, status: r.status };
}

/** Only the fields /people understands, nothing else from the page is forwarded. */
export function forwardBody(b) {
  const op = b && b.op;
  if (op === "list") return { op };
  if (op === "remove") return { op, slug: String(b.slug || "") };
  if (op === "save") {
    const out = { op, person: b.person && typeof b.person === "object" && !Array.isArray(b.person) ? b.person : {} };
    if (b.slug) out.slug = String(b.slug);
    if (b.newCode === true) out.newCode = true;
    return out;
  }
  return null;
}

const ERR_STATUS = { webchat_not_configured: 409, not_linked: 409, bad_code: 400, bad_op: 400, webchat_unreachable: 502 };

/**
 * POST /admin/api/webchat {op}: status | link {code} | unlink | list | save {person, slug?, newCode?} | remove {slug}.
 * -> {...answer, http} where http is the status to send to the page. The stored code never leaves the Worker; a new
 * user's code (from /people) is passed through once, as the web chat's own page does.
 */
export async function webchatAdmin(env0, b, { fetchImpl = fetch } = {}) {
  const op = b && b.op;
  const saved = env0.STATE ? await env0.STATE.get(WEBCHAT_CFG_KV, "json") : null;
  const env = withSaved(env0, saved);
  const err = (error, extra = {}) => ({ error, ...extra, http: ERR_STATUS[error] || 400 });
  if (op === "config") {
    const c = cleanCfg(b);
    if (c.error) return err(c.error, { detail: c.detail });
    if (!env0.STATE) return err("webchat_not_configured");
    await env0.STATE.put(WEBCHAT_CFG_KV, JSON.stringify({ ...c.cfg, at: new Date().toISOString() }));
    return webchatAdmin(env0, { op: "status" }, { fetchImpl });
  }
  const t = webchatTarget(env);
  const page = String(env.WEBCHAT_PAGE || "").trim();
  const link = env.STATE ? await env.STATE.get(WEBCHAT_KV, "json") : null;
  if (op === "status") {
    const from = (k, sk) => (env0[k] ? "deploy" : saved && saved[sk] ? "page" : "");
    return { configured: !!t, via: t ? t.via : null, linked: !!(link && link.enc), linked_at: (link && link.at) || null, page,
      settings: { url: env.WEBCHAT_URL, origin: env.WEBCHAT_ORIGIN, page, binding: !!(env.WEBCHAT && env.WEBCHAT.fetch),
        from: { url: from("WEBCHAT_URL", "url"), origin: from("WEBCHAT_ORIGIN", "origin"), page: from("WEBCHAT_PAGE", "page") } }, http: 200 };
  }
  if (op === "unlink") {
    if (env.STATE) await env.STATE.delete(WEBCHAT_KV);
    return { ok: true, http: 200 };
  }
  if (!t) return err("webchat_not_configured");
  if (op === "link") {
    const code = String((b && b.code) || "").trim();
    if (!CODE_RE.test(code)) return err("bad_code");
    const r = await callPeople(env, code, { op: "list" }, fetchImpl);
    if (r.status !== 200) return { error: r.error || "status_" + r.status, http: r.status >= 400 ? r.status : 502 };
    await env.STATE.put(WEBCHAT_KV, JSON.stringify({ ...(await sealToken(env.RUNNER_KEY, code)), at: new Date().toISOString() }));
    const { status, ...rest } = r;
    return { ok: true, linked: true, ...rest, http: 200 };
  }
  const fb = forwardBody(b);
  if (!fb) return err("bad_op");
  if (!link || !link.enc) return err("not_linked");
  let code;
  try { code = await openToken(env.RUNNER_KEY, link); } catch (e) { return err("not_linked", { detail: "stored code can't be read (RUNNER_KEY changed?) - connect again" }); }
  const r = await callPeople(env, code, fb, fetchImpl);
  const { status, ...rest } = r;
  if (status === 401 && r.error === "bad_access_code") return { error: "stored_code_rejected", http: 409 };
  if (status === 0) return err(r.error || "webchat_unreachable");
  return { ...rest, http: status };
}

export const WEBCHAT_SECTION_HTML = String.raw`<h2>Web chat users</h2><p class="muted">Who may use the agent web chat, and which agents each person may talk to. Saved by the web chat itself into its config repo (<code>config/people.json</code>, one commit per change). A new user gets a new access code that is shown <b>once</b>, right here: copy it or the invite text before you close it (only a hash is stored). Needs the web chat <b>owner</b> access code once (kept encrypted on this server, never shown again). People defined in the web chat's secrets are listed read-only. Guide: docs/ADMIN.md, "Web chat users".</p>
<p id="wcst" class="muted">not loaded yet</p>
<details id="wccfgd"><summary>Where is the web chat? (addresses)</summary>
<p>Web chat Worker <input id="wcurl" class="s28" placeholder="https://agent-webchat-token.&lt;account&gt;.workers.dev"><br>
Chat page origin <input id="wcorg" class="s22" placeholder="https://&lt;user&gt;.github.io"> <span class="muted">(the web chat Worker only answers this origin)</span><br>
Chat page address <input id="wcpg" class="s28" placeholder="https://&lt;user&gt;.github.io/agent-webchat/"> <span class="muted">(only for the invite text)</span><br>
<button id="wccfg">Save addresses</button> <span id="wccm"></span></p>
<p class="muted">A repository variable set at deploy time (WEBCHAT_URL / WEBCHAT_ORIGIN / WEBCHAT_PAGE) wins over these. Calls go through a service binding instead when the deploy added one (WEBCHAT_SERVICE).</p></details>
<p id="wclink" hidden><input id="wccode" type="password" autocomplete="off" class="s22" placeholder="web chat owner access code"> <button id="wcgo">Connect</button> <span id="wcmsg"></span></p>
<div id="wcmain" hidden><table><thead><tr><th>name</th><th>agents</th><th>opens with</th><th>role</th><th>expires</th><th>limits</th><th></th></tr></thead><tbody id="wcrows"></tbody></table>
<p class="muted" id="wcsec"></p>
<div id="wcnew" class="rst" hidden></div>
<fieldset id="wcform" class="mt"><legend id="wcleg">Add a user</legend>
<p>Name <input id="wcname" class="s9" placeholder="e.g. Abhinav"> &nbsp; Role <select id="wcrole"><option value="user">user</option><option value="readOnly">read-only (can't send)</option></select> &nbsp; Expires <input id="wcexp" type="date"> <span class="muted">(empty = never)</span></p>
<p>Agents (tap to pick; <b>all agents</b> = every current and future agent):</p><div id="wcag" class="pko"></div>
<p>Or type an agent id: <input id="wcagt" class="s9" list="wcagl" placeholder="agent id"> <button id="wcagadd" type="button">Add</button><datalist id="wcagl"></datalist> &nbsp; Opens with <select id="wcdef"></select></p>
<p>Requests per minute <input id="wcrate" type="number" min="1" max="1000" class="s5" placeholder="default"> &nbsp; Uploads <select id="wcup"><option value="">default</option><option value="true">allowed</option><option value="false">not allowed</option></select> &nbsp; Upload max MB <input id="wcmax" type="number" min="1" class="s5" placeholder="default"></p>
<p><button id="wcsave">Add user</button> <button id="wcclear" type="button">Clear</button> <span id="wcfm"></span></p></fieldset>
<p><button id="wcref">Refresh list</button> <button id="wcunlink" class="danger" title="forget the stored web chat owner code">Disconnect</button></p></div>
`;

export const WEBCHAT_SECTION_JS = String.raw`
let wcLoaded=false,wcAgents=[],wcSel=[],wcEdit="",wcPeople=[],wcPage="";
const wcErrs={owner_only:"that is not the web chat OWNER code",admin_only:"that code is not a web chat admin",bad_access_code:"the web chat does not know this code",bad_code:"type the code (8 to 200 characters)",config_not_writable:"the web chat can read but not write its config repo (check its ops App's repository access)",config_off:"the web chat has no config repo set up",pepper_missing:"the web chat has no OWNER_PEPPER secret, so it can't make codes",people_page_off:"the web chat's PEOPLE_ADMIN is off",webchat_not_configured:"this server does not know where the web chat is (repo variables WEBCHAT_SERVICE / WEBCHAT_URL, see docs/ADMIN.md)",webchat_unreachable:"no answer from the web chat Worker",not_linked:"connect with the web chat owner code first",stored_code_rejected:"the stored owner code stopped working (changed?): Disconnect, then connect again",exists:"a user with that name already exists",name_in_secret:"that name belongs to someone in the web chat secrets",pick_an_agent:"pick at least one agent",default_not_in_agents:"'Opens with' must be one of the picked agents",unknown_agent:"unknown agent",bad_name:"use letters, digits, spaces or - in the name (max 24 after cleaning)",name_required:"type a name",bad_expires:"bad expiry date",bad_rate:"requests per minute: 1 to 1000",bad_upload_max:"upload max MB: 1 to 100000",busy_try_again:"someone saved at the same moment: press Save again",not_found:"that user is gone (refresh the list)",rate_limited:"too many calls: wait a minute"};
const wcE=(d)=>esc(wcErrs[d.error]||d.error||"failed")+(d.agent?" ("+esc(d.agent)+")":"")+(d.detail?" - "+esc(d.detail):"");
const wcCall=async(b)=>{const r=await api("/admin/api/webchat",b,45000);return r.d||{}};
async function wcLoad(){const st=await wcCall({op:"status"});wcPage=st.page||"";const se=st.settings||{};
$("wcurl").value=se.url||"";$("wcorg").value=se.origin||"";$("wcpg").value=se.page||"";
const fr=se.from||{};$("wcurl").disabled=fr.url==="deploy";$("wcorg").disabled=fr.origin==="deploy";$("wcpg").disabled=fr.page==="deploy";
if(!st.configured)$("wccfgd").open=true;
$("wcst").textContent=!st.configured?"Not set up on this server yet (see docs/ADMIN.md, \"Web chat users\").":st.linked?"Connected to the web chat (owner code saved "+String(st.linked_at||"").slice(0,16).replace("T"," ")+" UTC).":"Not connected yet: type the web chat owner access code and press Connect.";
$("wclink").hidden=!st.configured||!!st.linked;$("wcmain").hidden=!st.linked;if(st.linked)await wcList()}
function wcLimits(p){return [p.ratePerMin?p.ratePerMin+"/min":"",p.uploads===false?"no uploads":p.uploads===true?"uploads on":"",p.uploadMaxMB?"max "+p.uploadMaxMB+" MB":""].filter(Boolean).join(", ")||"default"}
async function wcList(){$("wcfm").textContent="loading...";const d=await wcCall({op:"list"});if(d.error){$("wcfm").innerHTML='<span class="err">'+wcE(d)+'</span>';return}
$("wcfm").textContent="";wcAgents=d.agents||[];wcPeople=d.people||[];
$("wcrows").innerHTML=wcPeople.map((p)=>'<tr><td>'+esc(p.name)+(p.hasCode?'':' <span class="warn">(no code)</span>')+'</td><td>'+esc((p.agents||[]).map((a)=>a==="*"?"all agents":a).join(", "))+'</td><td>'+esc(p.defaultAgent||"first")+'</td><td>'+esc(p.role==="readOnly"?"read-only":p.role)+'</td><td>'+esc(p.expires||"never")+'</td><td>'+esc(wcLimits(p))+'</td><td><button data-wce="'+esc(p.slug)+'">Edit</button> <button data-wcn="'+esc(p.slug)+'">New code</button> <button class="danger" data-wcr="'+esc(p.slug)+'">Remove</button></td></tr>').join("")||'<tr><td colspan="7" class="muted">nobody yet</td></tr>';
$("wcsec").textContent=(d.secretPeople||[]).length?"Also in the web chat secrets (read-only here): "+d.secretPeople.map((p)=>p.name+(p.admin?" (admin)":"")).join(", "):"";
$("wcagl").innerHTML=wcAgents.map((a)=>'<option value="'+esc(a.id)+'">'+esc(a.name)+'</option>').join("");wcChips()}
function wcChips(){const known=[{id:"*",name:"all agents"}].concat(wcAgents);const extra=wcSel.filter((x)=>!known.some((a)=>a.id===x));
$("wcag").innerHTML=known.concat(extra.map((x)=>({id:x,name:x}))).map((a)=>'<button type="button" data-wca="'+esc(a.id)+'" class="'+(wcSel.indexOf(a.id)>=0?"on":"")+'" title="'+esc(a.id)+'">'+esc(a.name)+'</button>').join("");
const cur=$("wcdef").value;const opts=wcSel.indexOf("*")>=0?wcAgents.map((a)=>a.id):wcSel;
$("wcdef").innerHTML='<option value="">(first picked)</option>'+opts.map((x)=>'<option'+(x===cur?" selected":"")+'>'+esc(x)+'</option>').join("")}
function wcToggle(id){if(id==="*")wcSel=wcSel.indexOf("*")>=0?[]:["*"];else{wcSel=wcSel.filter((x)=>x!=="*");const i=wcSel.indexOf(id);if(i>=0)wcSel.splice(i,1);else wcSel.push(id)}wcChips()}
function wcClear(){wcEdit="";wcSel=[];for(const i of ["wcname","wcexp","wcrate","wcmax","wcagt"])$(i).value="";$("wcrole").value="user";$("wcup").value="";$("wcleg").textContent="Add a user";$("wcsave").textContent="Add user";wcChips()}
function wcFill(p){wcEdit=p.slug;wcSel=(p.agents||[]).slice();$("wcname").value=p.name;$("wcrole").value=p.role||"user";$("wcexp").value=p.expires||"";$("wcrate").value=p.ratePerMin||"";$("wcmax").value=p.uploadMaxMB||"";$("wcup").value=(p.uploads===true||p.uploads===false)?String(p.uploads):"";$("wcleg").textContent="Edit "+p.name;$("wcsave").textContent="Save changes";wcChips();$("wcdef").value=p.defaultAgent||"";$("wcform").scrollIntoView({block:"nearest"})}
function wcPerson(p){const o={name:p.name,agents:p.agents,role:p.role||"user"};if(p.defaultAgent)o.defaultAgent=p.defaultAgent;if(p.expires)o.expires=p.expires;if(p.ratePerMin)o.ratePerMin=Number(p.ratePerMin);if(p.uploads===true||p.uploads===false)o.uploads=p.uploads;if(p.uploadMaxMB)o.uploadMaxMB=Number(p.uploadMaxMB);return o}
function wcInvite(name,code){return "Hi "+name+", here is your access to the agent web chat:\n"+(wcPage||"(the web chat address)")+"\nAccess code: "+code+"\nKeep it private; it works only for you."}
function wcShow(name,code){const box=$("wcnew");box.hidden=false;box.innerHTML='<b>New access code for '+esc(name)+':</b> <code id="wccv">'+esc(code)+'</code> <button id="wccc">Copy code</button> <button id="wcci">Copy invite text</button> <button id="wccx">Done (hide)</button><br><span class="muted">Shown only now. Nobody can read it back later; if it is lost, press New code.</span>';
$("wccc").onclick=()=>navigator.clipboard.writeText(code);$("wcci").onclick=()=>navigator.clipboard.writeText(wcInvite(name,code));$("wccx").onclick=()=>{box.hidden=true;box.innerHTML=""}}
const wcDone=(d,what)=>{$("wcfm").innerHTML=d.error?'<span class="err">'+wcE(d)+'</span>':'<span class="ok">'+esc(what)+(d.commit?" (commit "+esc(String(d.commit).slice(0,7))+")":"")+'</span>'};
async function wcSave(){const p={name:$("wcname").value.trim(),agents:wcSel.slice(),role:$("wcrole").value,defaultAgent:$("wcdef").value,expires:$("wcexp").value,ratePerMin:$("wcrate").value,uploadMaxMB:$("wcmax").value,uploads:$("wcup").value===""?null:$("wcup").value==="true"};
$("wcfm").textContent="saving...";const d=await wcCall({op:"save",slug:wcEdit||undefined,person:wcPerson(p)});const msg=wcEdit?"Saved "+p.name:"Added "+p.name;wcDone(d,msg);if(d.error)return;if(d.code)wcShow(p.name,d.code);wcClear();await wcList();wcDone(d,msg)}
document.addEventListener("click",async(e)=>{const t=e.target;if(!t||!t.dataset)return;
if(t.dataset.wca!==undefined){wcToggle(t.dataset.wca);return}
const pe=(s)=>wcPeople.find((p)=>p.slug===s);
if(t.dataset.wce){const p=pe(t.dataset.wce);if(p)wcFill(p);return}
if(t.dataset.wcn){const p=pe(t.dataset.wcn);if(!p||!confirm("Make a new access code for "+p.name+"? The old code stops working at once."))return;$("wcfm").textContent="saving...";const d=await wcCall({op:"save",slug:p.slug,newCode:true,person:wcPerson(p)});wcDone(d,"New code made");if(d.code)wcShow(p.name,d.code);return}
if(t.dataset.wcr){const p=pe(t.dataset.wcr);if(!p||!confirm("Remove "+p.name+"? Their code stops working at once."))return;$("wcfm").textContent="removing...";const d=await wcCall({op:"remove",slug:p.slug});wcDone(d,"Removed "+p.name);if(!d.error){if(wcEdit===p.slug)wcClear();await wcList();wcDone(d,"Removed "+p.name)}}});
$("wcgo").onclick=async()=>{$("wcmsg").textContent="checking...";const d=await wcCall({op:"link",code:$("wccode").value});$("wccode").value="";if(d.error){$("wcmsg").innerHTML='<span class="err">'+wcE(d)+'</span>';return}$("wcmsg").textContent="";await wcLoad()};
$("wcunlink").onclick=async()=>{if(!confirm("Forget the stored web chat owner code? Users stay as they are."))return;await wcCall({op:"unlink"});await wcLoad()};
$("wccfg").onclick=async()=>{$("wccm").textContent="saving...";const d=await wcCall({op:"config",url:$("wcurl").value,origin:$("wcorg").value,page:$("wcpg").value});if(d.error){$("wccm").innerHTML='<span class="err">'+wcE(d)+'</span>';return}$("wccm").innerHTML='<span class="ok">saved</span>';await wcLoad()};
$("wcref").onclick=()=>wcList();$("wcclear").onclick=()=>wcClear();$("wcsave").onclick=()=>wcSave();
$("wcagadd").onclick=()=>{const v=$("wcagt").value.trim();if(v&&wcSel.indexOf(v)<0){wcSel=wcSel.filter((x)=>x!=="*");wcSel.push(v)}$("wcagt").value="";wcChips()};
$("wcagt").addEventListener("keydown",(e)=>{if(e.key==="Enter"){e.preventDefault();$("wcagadd").click()}});
`;
