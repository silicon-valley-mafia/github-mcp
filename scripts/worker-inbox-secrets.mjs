// Only fixed deployment keys and validated PC_INBOX_PAT_* names are managed.
// Never pass a credential in argv or copy the entire Actions secrets context.
import {spawnSync} from 'node:child_process';
import {appendFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {targets} from '../worker/src/pc-inbox-archive.js';

const pat=/^PC_INBOX_PAT_[A-Z0-9_]{1,64}$/;
const fixed=['PC_CONNECTIONS','GH_APP_ID','GH_APP_PRIVATE_KEY'];
export function references(env) {
  const names=new Set((env.PC_INBOX_PAT_NAMES||'').split(/[,\s]+/).filter(Boolean));
  if(env.PC_INBOX_ARCHIVE_TARGETS) {
    for(const t of targets(env))if(t.auth==='pat')names.add(t.secret);
  }
  if(names.size>3 || [...names].some(n=>!pat.test(n)))throw Error('invalid archive secret references');
  return [...names];
}

export async function removeAdmin(run, pause = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  const key = 'ADMIN_MASTER_PASSWORD';
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await pause(1000 * attempt);
    try {
      const bindings = JSON.parse(run(['list', '--format', 'json']));
      if (!Array.isArray(bindings) || !bindings.every(b => typeof b?.name === 'string' && b.name.trim())) continue;
      if (!bindings.some(b => b.name === key)) return;
      if (attempt < 3) run(['delete', key]);
    } catch { /* Even a lost delete reply requires a fresh list. */ }
  }
  throw Error('ADMIN_MASTER_PASSWORD removal not verified');
}

export function sync(env,run) {
  const desired=new Map(fixed.map(k=>[k,env[k]]));
  for(let i=1;i<=3;i++) {
    const name=env[`PAT_NAME_${i}`];
    if(!name)continue;
    if(!pat.test(name))throw Error('invalid archive secret reference');
    desired.set(name,env[`PAT_VALUE_${i}`]);
  }
  const existing=JSON.parse(run(['list','--format','json']));
  if(!Array.isArray(existing))throw Error('cannot list Worker secrets');
  for(const [name,value] of desired)if(value)run(['put',name],value);
  for(const {name} of existing) {
    if((fixed.includes(name)||pat.test(name)) && !desired.get(name))run(['delete',name]);
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    if(process.argv[2]==='names') {
      const names=references(process.env);
      names.forEach((name,i)=>appendFileSync(process.env.GITHUB_OUTPUT,`pat${i+1}=${name}\n`));
    } else if(process.argv[2]==='sync' || process.argv[2]==='remove-admin') {
      const {PATH,HOME,CLOUDFLARE_API_TOKEN,CLOUDFLARE_ACCOUNT_ID}=process.env;
      const run=(args,input)=>{
        const r=spawnSync('npx',['--yes','wrangler@4.169.1','secret',...args],{
          env:{PATH,HOME,CLOUDFLARE_API_TOKEN,CLOUDFLARE_ACCOUNT_ID,CI:'true',WRANGLER_SEND_METRICS:'false'},
          input:input??'',encoding:'utf8',timeout:90000
        });
        if(r.status!==0)throw Error('secret sync failed');
        return r.stdout;
      };
      if(process.argv[2]==='remove-admin') {
        if(process.env.ADMIN_MASTER_PASSWORD) throw Error('unexpected configured password');
        await removeAdmin(run);
        console.log("ADMIN_MASTER_PASSWORD verified absent (admin login mode 'both' will refuse logins)");
      } else sync(process.env,run);
    } else throw Error('invalid mode');
  } catch {
    if(process.argv[2]==='remove-admin') console.error('::error::ADMIN_MASTER_PASSWORD absence could not be verified. Check Worker secrets and permissions.');
    else console.error('Worker inbox configuration failed. Check target JSON, PAT references and Worker secret permissions.');
    process.exitCode=1;
  }
}
