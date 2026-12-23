// Run from the repository root with Node 20+. No package installation.
// Only inspect source text and workflow metadata, never deployment values.
import {readFileSync, readdirSync, writeFileSync, existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {RUNNER_SETTINGS, TIMED_MIRROR_SETTINGS} from '../worker/src/runner-settings.js';
import {REPO_SETTINGS} from '../worker/src/repo-settings.js';
import {logFields} from '../worker/src/admin-next/log-writes.js';
import {roles, drillRole, historyKey} from '../worker/src/storage-roles.js';

const read = path => readFileSync(path,'utf8').replace(/\r\n/g,'\n');
const cell = value => String(value).replace(/</g,'&lt;').replace(/\|/g,'\\|').replace(/\s+/g,' ').trim();
const code = v => '`'+cell(v)+'`';
const sorted = set => [...set].sort();
const settings = {...RUNNER_SETTINGS,...TIMED_MIRROR_SETTINGS,...REPO_SETTINGS};
const valid = /^[A-Z_][A-Z0-9_]*$/;

function* files(dir) {
  for (const entry of readdirSync(dir,{withFileTypes:true})) {
    if (/^(?:node_modules|tests?|test-browser|test-workerd|fixtures|dist|coverage|\.git)$/.test(entry.name)) continue;
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) yield* files(path);
    else if (entry.isFile() && /\.(?:[cm]?[jt]s|sh)$/.test(path) && !/\.(?:test|gen)\.[^.]+$/.test(path)) yield path;
  }
}

export function sourceNames(source, shell=false) {
  const found = new Set();
  // Keep quoted strings (including literal keys) intact while dropping comments.
  const text = shell ? source.replace(/^\s*#.*$/gm,'') :
    source.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
      part=>part.startsWith('/')?' ':part);
  const collect = (s,re) => { for(const m of s.matchAll(re)) found.add(m[1]); };
  if(shell) {
    // Include inherited inputs and defaults, not ordinary local shell variables.
    const locals = new Set([...text.matchAll(/(?:^|;)\s*(?:local |export )?([A-Z]\w*)=/gm)].map(m=>m[1]));
    for (const [,name] of text.matchAll(/\$\{?([A-Z][A-Z0-9_]*)\b/g))
      if (!locals.has(name) && !['ARGS','R','LANE'].includes(name)) found.add(name);
    for (const [,name] of text.matchAll(/\$\{([A-Z][A-Z0-9_]*):[-?+=]/g)) {
      if (!new RegExp(`^\\s*${name}=(?!["']?\\$\\{${name}:)`,'m').test(text)) found.add(name);
    }
    return found;
  }
  collect(text,/\benv\s*\??\.\s*([A-Z][A-Z0-9_]*)\b/g);
  collect(text,/\benv\s*(?:\?\.)?\[\s*['"`]([A-Z][A-Z0-9_]*)['"`]\s*\]/g);
  collect(text,/\b(?:get|read|load|parse)(?:Env|Setting|Config)\w*\(\s*['"`]([A-Z][A-Z0-9_]*)['"`]/g);
  // limit(env,'...'), envGet, and helpers receiving process.env or a literal key.
  collect(text,/\b(?!ghApi\b)\w+\s*\(\s*(?:process\.)?env\s*,\s*['"`]([A-Z][A-Z0-9_]*)['"`]/g);
  collect(text,/(?<![\w.])(?:get|limit|parseRunnerSetting|readEnv|envGet|getEnv|envInt|envBool|envString|setting)\s*\(\s*['"`]([A-Z][A-Z0-9_]*)['"`]/g);
  for(const [,body] of text.matchAll(/\b(?:const|let|var)\s*\{([^{}]+)\}\s*=\s*(?:process\.)?env\b/g))
    collect(body,/(?:^|,)\s*([A-Z][A-Z0-9_]*)\b/g);
  for(const [,body] of text.matchAll(/\b(?:TOKEN_VARS|SECRET_ENV|SETTING_KEYS|WIN_KEEP)\s*=\s*\[([^\]]*)\]/g))
    collect(body,/['"]([A-Z][A-Z0-9_]*)['"]/g);
  for(const [,suffix] of text.matchAll(/env\[prefix\s*\+\s*['"]([A-Z_]+)['"]\]/g))
    for(const sink of ['AUDIT','TAIL']) found.add(`MCP_${sink}_UPLOAD_${suffix}`);
  return found;
}

// Extract only the block mappings used by this repository, not arbitrary
// YAML. Keep expressions in run blocks but never treat script lines as keys.
function workflow(text,file) {
  const w={jobs:{},env:{},expressions:[]};
  const stack=[];
  let block=-1;
  const scalar=s=>s.trim().replace(/^(['"])(.*)\1$/,'$2');
  const fail=()=>{throw Error(`Unsupported workflow metadata in ${file}; use block mappings`);};
  for(const line of text.split('\n')) {
    if(!line.trim())continue;
    const indent=line.search(/\S/);
    if(block>=0 && indent>block){ w.expressions.push(line); continue; }
    block=-1;
    const clean=line.replace(/"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|(?:^|\s)#.*$/g,
      s=>s.trimStart().startsWith('#')?'':s).trim();
    if(!clean)continue;
    w.expressions.push(clean);
    while(stack.length && stack.at(-1).indent>=indent)stack.pop();
    const m=/^(?:-\s+)?['"]?([\w-]+)['"]?\s*:\s*(.*)$/.exec(clean);
    if(!m) {
      if(stack.at(-1)?.key==='on' && /^- [\w-]+$/.test(clean))w.on[clean.slice(2)]={};
      continue;
    }
    const [,key,value]=m;
    const parent=stack.at(-1)?.key;
    if(/^[|>][-+0-9]*$/.test(value))block=indent;
    if(!indent && key==='name')w.name=scalar(value);
    if(!indent && key==='on') {
      if(value.startsWith('{'))fail();
      w.on=value?value.replace(/^\[|\]$/g,'').split(',').map(scalar):{};
    } else if(parent==='on') {
      if(key==='schedule' && value)fail();
      w.on[key]=key==='schedule'?[]:{};
    } else if(parent==='schedule' && key==='cron')w.on.schedule.push({cron:scalar(value)});
    if(!indent && key==='jobs' && value)fail();
    if(parent==='jobs') {
      if(value)fail();
      w.jobs[key]={};
    }
    if(stack.length===2 && stack[0].key==='jobs' && key==='timeout-minutes')
      w.jobs[parent][key]=scalar(value);
    if(parent==='env')w.env[key]=true;
    if(key==='env' && value.startsWith('{')) {
      for(const [,name] of value.matchAll(/(?:^|[,{])\s*['"]?([A-Z][A-Z0-9_]*)['"]?\s*:/g))w.env[name]=true;
    }
    if(!value)stack.push({indent,key});
  }
  if(!Object.keys(w.jobs).length || w.on?.schedule?.length===0)fail();
  return w;
}
function workflows() {
  const paths = readdirSync('.github/workflows').filter(f=>/\.ya?ml$/.test(f)).sort();
  return paths.map(file=>[file,workflow(read('.github/workflows/'+file),file)]);
}

export function inventory() {
  const names = new Map(), jobs = [];
  function add(name,kind) {
    if (!valid.test(name)) return;
    if (!names.has(name)) names.set(name,new Set());
    names.get(name).add(kind);
  }
  for(const area of ['worker','runner','scripts']) for(const f of files(area))
    for(const key of sourceNames(read(f),f.endsWith('.sh'))) add(key,area);
  for(const [key,rule] of Object.entries(settings)) add(key,rule.scope || (key in REPO_SETTINGS?'vars':'runner'));
  // logEnv reads env[k] for each field in the shared admin registry.
  for(const key of Object.keys(logFields)) add(key,'runner');
  for(const [role,key] of Object.entries({...roles,...drillRole})) {
    add(key,'worker');
    add(role==='drill'?key+'_OLD':historyKey(role),'worker');
  }
  const wrangler = read('worker/wrangler.toml');
  for(const [,name] of wrangler.matchAll(/^(?:binding|name)\s*=\s*"([A-Z][A-Z0-9_]*)"/gm)) add(name,'binding');
  for(const [,name] of wrangler.matchAll(/^([A-Z][A-Z0-9_]*)\s*=/gm)) add(name,'worker');
  for(const [file,w] of workflows()) {
    const secrets = new Set();
    function walk(v) {
      if(typeof v==='string') {
        if (/\bgithub\.token\b/.test(v)) secrets.add('GITHUB_TOKEN (automatic)');
        for(const [,kind,key] of v.matchAll(/(?<![\w-])(secrets|vars|env)\.([\w-]+)/g)) register(kind,key);
        for(const [,kind,key] of v.matchAll(/\b(secrets|vars|env)\[\s*['"]([\w-]+)['"]\s*\]/g)) register(kind,key);
        for(const [,expr] of v.matchAll(/\bsecrets\[\s*([^'"\]]+)\]/g)) secrets.add(`dynamic: ${expr.trim()}`);
      } else if(v && typeof v==='object') {
        if(v.env && typeof v.env==='object') for(const key of Object.keys(v.env)) add(key,'job');
        for(const item of Object.values(v)) walk(item);
      }
    }
    function register(kind,key) {
      if(kind==='secrets') secrets.add(key);
      add(kind==='env'?key:key.toUpperCase(),kind==='env'?'job':kind);
    }
    walk(w);
    const on=w.on;
    const events=typeof on==='string'?[on]:Array.isArray(on)?on:Object.keys(on||{});
    if(!events.length || !w.jobs) throw Error(`Missing triggers or jobs: ${file}`);
    const times=Object.entries(w.jobs).map(([id,j])=>`${id}: ${j['timeout-minutes']||'not set'}`);
    jobs.push({file,title:w.name||file,events,cron:(on.schedule||[]).map(x=>x.cron),times,secrets:sorted(secrets)});
  }
  const cron = wrangler.match(/^crons\s*=\s*(\[[^\n]*?\])/m);
  return {names,jobs,workerCron:cron?JSON.parse(cron[1]):[]};
}

export function generate(check) {
  const {names,jobs,workerCron}=inventory();
  const manifest=JSON.parse(read('docs/env-descriptions.json'));
  const missing=[];
  const description=(section,key,fallback)=>{
    const s=Object.hasOwn(manifest[section],key)?manifest[section][key]:fallback;
    if(typeof s!=='string'||!s.trim()) missing.push(key);
    return cell(s||'').replace(/^#\d+:\s*/,'');
  };
  const banner='<!-- Generated by scripts/gen-env-docs.mjs. Edit docs/env-descriptions.json or the source settings, then regenerate. -->';
  const env=[banner,'','# Environment and settings','',
    'For incidents see [First 5 minutes](INCIDENT.md). See [workflows](WORKFLOWS.md) for dispatch and [operator setup](OWNER-SETUP.md) for configuration.','',
    '[Settings](#settings) · [Platform names](#platform-names) · [Workflow-local names](#workflow-local-names)','',
    '**Sources:** `secrets` and `vars` are Actions references (repository or selected environment); `job` is a workflow-local name, not necessarily a setting. `binding` is provisioned in Cloudflare. `worker` includes deployment settings and runtime overrides; `runner` includes hosted, local and test utilities. `scripts` marks helper and maintenance scripts. `workflow` denotes a workflow-scoped setting. Never store credentials as plain variables.','',
    'Changing an Actions value does not update a running process. Apply Worker settings or redeploy for Worker changes; start a new runner for startup settings. Job inputs apply on the next run. Local processes inherit their environment at launch. Defaults below describe the reader; a workflow or saved setting can override them.','',
    'The hosted runner serves for at most 345 minutes. Its Actions job has a separate 355-minute timeout, leaving time for cleanup.','',
    'To update both references, run `node scripts/gen-env-docs.mjs` from the repository root. Add descriptions to `docs/env-descriptions.json` unless supplied by the settings registries. Check with `node scripts/gen-env-docs.mjs --check`. For computed names, update the scanner and its tests alongside the reader.'];
  const groups={'Settings':[], 'Platform names':[], 'Workflow-local names':[]};
  const platform=new Set(manifest.platform);
  const internal=new Set(manifest.internal);
  for(const key of sorted(names.keys())) {
    const rule=settings[key];
    let limits=rule?.def===undefined?'':` Default ${rule.def}; ${rule.lo}–${rule.hi} ${rule.unit}${'off' in rule?' or off':''}.`;
    if(Object.hasOwn(logFields,key)){
      const [,def,,lo,hi]=logFields[key];
      limits=typeof def==='boolean'?` Default ${def?'on':'off'}; on/off.`:` Default ${def}; ${lo}–${hi}.`;
    }
    const sources=sorted(names.get(key));
    const local=internal.has(key)||sources.every(s=>s==='job'||s==='scripts')&&sources.includes('job');
    const group=platform.has(key)?'Platform names':local?'Workflow-local names':'Settings';
    groups[group].push(`| ${code(key)} | ${sources.join(', ')} | ${description('variables',key,rule?.help)}${limits} |`);
  }
  for(const [heading,rows] of Object.entries(groups))
    env.push('',`## ${heading}`,'','| Name | Sources | Purpose and constraints |','|---|---|---|',...rows);
  const wf=[banner,'','# GitHub Actions workflows','',
    'Schedules are UTC cron expressions. Timeouts are job limits in minutes, not completion estimates. Secrets are referenced names, including optional and conditional reads; no values are read. Open the linked file for event filters, permissions, inputs and environment gates. See [settings](ENV.md).','',
    '| Workflow | Purpose | Triggers | Schedule (UTC) | Timeout by job (min) | Secrets referenced |','|---|---|---|---|---|---|'];
  for(const j of jobs) wf.push(`| [${cell(j.title)}](../.github/workflows/${j.file}) | ${description('workflows',j.file)} | ${j.events.join(', ')} | ${j.cron.map(code).join(', ')||'—'} | ${j.times.map(cell).join('; ')} | ${j.secrets.map(code).join(', ')||'—'} |`);
  if(workerCron.length) wf.push('',`Separate from Actions: [Worker cron](../worker/wrangler.toml) runs on ${workerCron.map(code).join(', ')} UTC.`);
  if(missing.length) throw Error(`Undocumented in docs/env-descriptions.json: ${missing.join(', ')}`);
  const stale=[];
  for(const [path,lines] of [['docs/ENV.md',env],['docs/WORKFLOWS.md',wf]]) {
    const text=lines.join('\n')+'\n';
    if(!check) writeFileSync(path,text);
    else if(!existsSync(path)||read(path)!==text) stale.push(path);
  }
  if(stale.length) throw Error(`Stale: ${stale.join(', ')}. Run node scripts/gen-env-docs.mjs`);
  console.log(`${names.size} environment names; ${jobs.length} workflows`);
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) generate(process.argv.includes('--check'));
