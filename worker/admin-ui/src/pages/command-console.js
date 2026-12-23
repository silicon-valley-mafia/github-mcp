import { request } from '../core/api.js';
import { action, agentSheet, element } from '../ui/components.js';
import { scrubEvent } from '../../../src/admin-events.js';

const endpoint = '/admin/api/fullapp';
const parse = text => text?.trim() ? JSON.parse(text) : undefined;
const secret = /token|secret|password|credential|private.?key|authorization|cookie|signature|jwt|client.?id|access.?key|session|bearer|api.?key|encrypted|webhook|pem/i;

export function refusalReason(result) {
  const fallback='Request refused or failed.';
  let reason=result?.error || (result?.isError && result.text);
  if(typeof reason==='string' && /^[\s]*[{\[]/.test(reason)) {
    try {reason=JSON.parse(reason);} catch {return fallback;}
  }
  if(reason && typeof reason==='object') reason=reason.error?.message || reason.error || reason.message || reason.reason;
  if(typeof reason!=='string'||!reason.trim())return fallback;
  const text=scrubEvent(reason).split(/[\r\n]/)[0]
    .replace(/https?:\/\/\S+|\b(?:CANARY\w*|gh\w_|github_pat_)\S*|[A-Za-z0-9_+/=-]{28,}/gi,'[hidden]')
    .replace(/\b(token|secret|password|credential|key|authorization|cookie|signature|bearer|api[_-]?key)\b\s*[:=]\s*.*$/i,'[hidden]');
  if(!text || /[{}<>]|-----BEGIN|CANARY/i.test(text))return fallback;
  if (secret.test(text) && !/redacted|\[hidden\]/i.test(text)) {
    if(/(?:token|credential).*(?:unavailable|not available|missing|required|expired|revoked)/i.test(text))
      return 'Refused: the required credential is missing, expired or unavailable.';
    return 'Refused: credential-related details hidden.';
  }
  return 'Refused: '+text.slice(0,240);
}

function typed(type, raw) {
  if (type === 'integer' || type === 'number') {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error();
    return n;
  }
  if (type === 'boolean') return raw === 'true';
  return type === 'array' || type === 'object' ? JSON.parse(raw) : raw;
}

export function runBody(schema, fields, extra, dry = true) {
  const params = Object.create(null), q = Object.create(null), b = Object.create(null);
  for (const {area,name,type,value} of fields) {
    const raw = value.trim();
    if (!raw) continue;
    if (area === 'path') params[name] = raw;
    else (area === 'query' ? q : b)[name] = typed(type,raw);
  }
  const rawQuery = parse(extra.query), rawBody = parse(extra.body);
  const query = Object.keys(q).length || rawQuery ? {...q,...rawQuery} : undefined;
  const body = rawBody !== undefined && (typeof rawBody !== 'object' || Array.isArray(rawBody))
    ? rawBody : Object.keys(b).length || rawBody ? {...b,...rawBody} : undefined;
  return {action:'run',command:schema.command,params,query,body,account:extra.account.trim() || undefined,dry_run:dry};
}

export function graphBody(text,variables,account,dry = true) {
  const graphql = text.trim();
  if (!graphql) throw new Error();
  return {action:'graphql',graphql,variables:parse(variables),account:account.trim() || undefined,dry_run:dry};
}

// The server decides permission. Treat ambiguous operations as high-risk for review.
export function displayRisk(body,schema) {
  if (body.action === 'graphql') return /\b(mutation|subscription)\b/i.test(body.graphql) ? 5 : 2;
  return [1,2,3,4,5].includes(schema?.risk) ? schema.risk : 5;
}

// Never echo unstructured runner text, headers, request bodies, or arbitrary
// strings (including values returned through GraphQL aliases). Show structure
// and safe status metadata, with a bound on deeply nested or large responses.
export function safeResult(response) {
  let value = response;
  if (typeof response?.text === 'string') {
    try { value = JSON.parse(response.text); } catch { return '[unstructured response hidden]'; }
  }
  let remaining = 1000;
  function clean(v,key,depth) {
    if (--remaining < 0 || depth > 12) return '[truncated]';
    if (secret.test(key) || /^(headers?|body|params|query|variables|content|url|text|value|key|data_uri|message|email)$/i.test(key)) return '[hidden]';
    if (v == null || typeof v === 'boolean') return v;
    if (typeof v === 'number') return /^(id|number|status|total|count|risk|size|missing_permissions|total_count)$/.test(key) ? v : '[hidden]';
    if (typeof v === 'string') {
      if (/^(method|state|status|type|conclusion)$/.test(key) && /^(GET|HEAD|PUT|POST|DELETE|PATCH|open|closed|active|pending|completed|success|failure|User|Organization)$/.test(v)) return v;
      return '[hidden]';
    }
    if (Array.isArray(v)) return v.slice(0,100).map(item=>clean(item,key,depth+1));
    const out = Object.create(null);
    let index = 0;
    for (const [k,item] of Object.entries(v).slice(0,100)) {
      if (remaining <= 0) { out.truncated = true; break; }
      // Map arbitrary response keys (including aliases) to neutral labels.
      const label = /^(id|number|status|total|count|risk|size|missing_permissions|total_count|method|state|type|conclusion|data|items|nodes|edges|result|results|errors|ok|dry_run|pageInfo|viewer|repository|owner|login|name|issues|url|path|permissions|message|headers|body)$/.test(k) ? k : 'field_' + (++index);
      out[label] = clean(item,k,depth+1);
    }
    return out;
  }
  return clean(value,'',0);
}

function resultBox(host, title, value) {
  const details = element('details');
  details.append(element('summary',title),element('pre',JSON.stringify(value,null,2),'key-diff'));
  host.replaceChildren(details);
}

export function confirmCommand(title, description, danger, execute, onCancel) {
  const sheet = agentSheet(title);
  if (danger) sheet.classList.add('agent-risk');
  const cancel = action('Cancel',()=>sheet.close());
  if (onCancel) sheet.addEventListener('close',()=>{
    if (!confirm.disabled) onCancel();
  },{once:true});
  const confirm = action('Confirm and continue',()=>{
    confirm.disabled = true;
    sheet.close();
    execute();
  },danger ? 'danger' : '');
  sheet.append(element('p',description),cancel,confirm);
  cancel.focus();
}

function editor(parent,title,name,lines=false,options) {
  const label = element('label',title);
  const node = element(options ? 'select' : lines ? 'textarea' : 'input');
  node.name = name;
  node.autocomplete = 'off';
  node.spellcheck = false;
  if (lines) node.rows = 4;
  if (options) for (const option of ['',...options]) node.append(element('option',String(option)));
  if (!options && !lines && secret.test(name)) node.type = 'password';
  label.append(node);
  parent.append(label);
  return node;
}

export function consoleBox(schema) {
  const box = element('section','','card');
  const label = schema ? schema.command : 'GraphQL';
  box.append(element('h3',label + ' console'));
  let build;
  if (schema) {
    box.append(element('p',`${schema.method} ${schema.path} · Risk ${schema.risk} · ${schema.risk_text}`),
      element('p',(schema.permissions || []).join(', ')));
    if (!schema.works_with_installation_token) box.append(element('p',schema.signed_with || 'Requires a signed-in user.'));
    const controls = [];
    for (const area of ['path','query','body']) {
      const fields = area === 'path' ? schema.path_params.map(name=>({name,required:true,type:'string'})) : schema.fields?.[area] || [];
      for (const f of fields) {
        const options = f.enum || (f.type === 'boolean' ? ['true','false'] : undefined);
        const node = editor(box,`${area}: ${f.name} (${f.type})${f.required ? ' *' : ''}`,area+'.'+f.name,false,options);
        if (!options && ['integer','number'].includes(f.type)) node.type = 'number';
        controls.push({area,name:f.name,type:f.type,node});
      }
    }
    const account = editor(box,'Installation account','rest-account');
    const query = editor(box,'Additional query JSON','rest-query',true);
    const body = editor(box,'Additional body JSON (overrides fields)','rest-body',true);
    build = () => runBody(schema,controls.map(f=>({...f,value:f.node.value})),{account:account.value,query:query.value,body:body.value});
  } else {
    const query = editor(box,'Query or mutation','graphql',true);
    const variables = editor(box,'Variables JSON','graphql-variables',true);
    const account = editor(box,'GraphQL installation','graphql-account');
    build = () => graphBody(query.value,variables.value,account.value);
  }
  const status = element('p');
  status.setAttribute('role','status');
  const output = element('div');
  let preview,revision=0;
  const invalidate = () => {
    revision++;
    preview = undefined;
    run.disabled = true;
    output.replaceChildren();
    status.textContent = 'Dry run required before execution.';
  };
  const dry = action('Dry run '+label,()=>submit(true));
  const run = action('Run '+label,()=>submit(false));
  box.oninput = box.onchange = invalidate;
  invalidate();
  async function submit(isPreview) {
    let body;
    try { body = build(); } catch { invalidate(); status.textContent = 'Check the document and JSON fields.'; return; }
    const snapshot = JSON.stringify(body);
    const risk = displayRisk(body,schema);
    if (!isPreview && snapshot !== preview) return invalidate();
    const current = revision;
    async function send() {
      if (!box.isConnected || revision !== current || dry.disabled) return;
      if (!isPreview && preview !== snapshot) return;
      preview = undefined;
      run.disabled = dry.disabled = true;
      output.replaceChildren();
      status.textContent = isPreview ? 'Preparing preview…' : 'Running…';
      try {
        const result = await request(endpoint,{...body,dry_run:isPreview,...(isPreview?{}:{confirm:true})},async(url,options)=>{
          const response=await fetch(url,options);
          if(!response.ok && [400,403,404,409,422].includes(response.status)) {
            const data=await response.json().catch(()=>({}));
            return Response.json({error:data.error || 'Server refused the request.'});
          }
          return response;
        });
        if (revision !== current) return;
        if (!result || typeof result !== 'object' || result.error || result.isError || result.outcome_unknown || result.ok === false ||
            (result.ok !== true && !result.text && !result.content && !result.dry_run)) {
          status.textContent = result?.outcome_unknown ? 'Outcome unknown. Check before repeating.' : refusalReason(result);
          return;
        }
        if (isPreview) { preview = snapshot; run.disabled = false; }
        status.textContent = isPreview ? `Preview ready · Risk ${risk}. Nothing executed.` : 'Request completed.';
        resultBox(output,'View filtered JSON',safeResult(result));
      } catch {
        status.textContent = isPreview ? 'Preview unavailable. Nothing executed.' : 'Outcome unknown. Check before repeating.';
      } finally { dry.disabled = false; }
    }
    if (isPreview) return send();
    confirmCommand('Run '+label+' · Risk '+risk,
      'Execute the reviewed request for '+(/^[a-z0-9-]{1,39}$/i.test(body.account || '') ? body.account : 'the resolved installation')+'? '+
      (risk >= 4 ? 'This can change or delete data or permissions.' : 'This is not a dry run.'),risk >= 4,send,()=>{
        if (revision === current && preview === snapshot) status.textContent = 'Not run - cancelled';
      });
  }
  box.append(dry,run,status,output);
  return box;
}

export function serverControls(data, reload) {
  const box = element('section','','card');
  box.append(element('h2','Server App commands'));
  const app = editor(box,'GitHub App','server-app',false,data.apps);
  app.value = data.cfg.app || '';
  const enabled = editor(box,'Server access','server-access',false,['off','on']);
  enabled.firstChild.remove();
  enabled.value = data.cfg.on ? 'on' : 'off';
  const status = element('p');
  status.setAttribute('role','status');
  const accounts = element('div');
  function save(body) {
    confirmCommand('Review server access',body.on ? `Enable ${body.app} for every eligible connection?` :
      'Disable App commands for connections.'+(body.app ? ' Selected App: '+body.app : ''),body.on,async()=>{
      if (!box.isConnected || box.inert) return;
      box.inert = true;
      try {
        const result = await request(endpoint,body);
        if (!result.ok) throw new Error();
        await reload(result.warning);
      } catch { status.textContent = 'Save unconfirmed. Refresh before retrying.'; }
      finally { box.inert = false; }
    });
  }
  box.append(action('Save server access',()=>save({action:'set',on:enabled.value==='on',app:app.value})),
    action('Switch off now',()=>save({action:'set',on:false})),
    action('Check installations',async()=>{
      accounts.replaceChildren();
      status.textContent = 'Checking…';
      try {
        const result = await request(endpoint,{action:'accounts'});
        if (result.error || result.isError) throw new Error();
        const rows = JSON.parse(result.text).accounts;
        status.textContent = rows.length+' approved installations';
        for (const row of rows) {
          const account = /^[a-z0-9-]{1,39}$/i.test(row.account) ? row.account : 'Installation';
          const missing = (row.missing || []).filter(key=>data.permissions.some(p=>p.key===key));
          accounts.append(element('p',account+' · '+(row.missing_permissions == null ? 'Permissions unavailable' :
            Number(row.missing_permissions)+' missing: '+missing.join(', '))));
        }
      } catch { status.textContent = 'Installation check unavailable.'; }
    }),status,accounts);
  return box;
}
