// Run from the repository root with Node 20+ and Python 3 + PyYAML.
// Only inspect source text and workflow metadata, never deployment values.
import {readFileSync, readdirSync, writeFileSync, existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {RUNNER_SETTINGS, TIMED_MIRROR_SETTINGS} from '../worker/src/runner-settings.js';
import {REPO_SETTINGS} from '../worker/src/repo-settings.js';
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
  const text = source.replace(shell ? /^\s*#.*$/gm : /^\s*\/\/.*$/gm,'');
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
  collect(text,/\b(?:get|limit|parseRunnerSetting|readEnv|envGet|getEnv|envInt|envBool|envString|setting)\s*\(\s*['"`]([A-Z][A-Z0-9_]*)['"`]/g);
  for(const [,body] of text.matchAll(/\b(?:const|let|var)\s*\{([^{}]+)\}\s*=\s*(?:process\.)?env\b/g))
    collect(body,/(?:^|,)\s*([A-Z][A-Z0-9_]*)\b/g);
  for(const [,body] of text.matchAll(/\b(?:TOKEN_VARS|SECRET_ENV|SETTING_KEYS|WIN_KEEP)\s*=\s*\[([^\]]*)\]/g))
    collect(body,/['"]([A-Z][A-Z0-9_]*)['"]/g);
  for(const [,suffix] of text.matchAll(/env\[prefix\s*\+\s*['"]([A-Z_]+)['"]\]/g))
    for(const sink of ['AUDIT','TAIL']) found.add(`MCP_${sink}_UPLOAD_${suffix}`);
  return found;
}

// BaseLoader preserves GitHub's "on" key, numeric strings and expression text.
// Parse block scalars as strings, not as jobs or triggers. Never execute YAML.
function workflows() {
  const paths = readdirSync('.github/workflows').filter(f=>/\.ya?ml$/.test(f)).sort();
  const raw = execFileSync('python3',['-c',`
import json,sys,yaml
print(json.dumps([yaml.load(s,Loader=yaml.BaseLoader) for s in json.load(sys.stdin)]))
`],{input:JSON.stringify(paths.map(p=>read('.github/workflows/'+p))),encoding:'utf8',maxBuffer:16*1024*1024});
  return JSON.parse(raw).map((w,i)=>[paths[i],w]);
}

export function inventory() {
  const names = new Map(), jobs = [];
  function add(name,kind) {
    if (!valid.test(name)) return;
    if (!names.has(name)) names.set(name,new Set());
    names.get(name).add(kind);
  }
  for(const area of ['worker','runner']) for(const f of files(area))
    for(const key of sourceNames(read(f),f.endsWith('.sh'))) add(key,area);
  for(const [key,rule] of Object.entries(settings)) add(key,rule.scope || (key in REPO_SETTINGS?'vars':'runner'));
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
    '**Sources:** `secrets` and `vars` are Actions references (repository or selected environment); `job` is a workflow-local name, not necessarily a setting. `binding` is provisioned in Cloudflare. `worker` includes deployment settings and runtime overrides; `runner` includes hosted, local and test utilities. `workflow` denotes a workflow-scoped setting. Never store credentials as plain variables.','',
    'Changing an Actions value does not update a running process. Apply Worker settings or redeploy for Worker changes; start a new runner for startup settings. Job inputs apply on the next run. Local processes inherit their environment at launch. Defaults below describe the reader; a workflow or saved setting can override them.','',
    'To update both references, install PyYAML 6.0.3 for Python 3 and run `node scripts/gen-env-docs.mjs` from the repository root. Add new descriptions to `docs/env-descriptions.json` unless supplied by the settings registries. Check with `node scripts/gen-env-docs.mjs --check`. For computed names, update the scanner and its tests alongside the reader.','',
    '| Name | Sources | Purpose and constraints |','|---|---|---|'];
  for(const key of sorted(names.keys())) {
    const rule=settings[key];
    const limits=rule?.def===undefined?'':` Default ${rule.def}; ${rule.lo}–${rule.hi} ${rule.unit}${'off' in rule?' or off':''}.`;
    env.push(`| ${code(key)} | ${sorted(names.get(key)).join(', ')} | ${description('variables',key,rule?.help)}${limits} |`);
  }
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
