import {randomBytes} from 'node:crypto';

const MAX_BASES=50;
const strict=()=>({tip:null,bases:[]});
function fail() { throw Error('git_push: cannot verify remote target or default branch; nothing pushed'); }
function advertised(reply) {
  if(reply.code!==0 || reply.truncated) fail();
  const refs=new Map();
  for(const line of reply.stdout.split(/\r?\n/)) {
    if(!line)continue;
    const match=/^([0-9a-f]{40}(?:[0-9a-f]{24})?)\t([^\s]+)$/.exec(line);
    if(!match || /^0+$/.test(match[1]) || refs.has(match[2]))fail();
    refs.set(match[2],match[1]);
  }
  return refs;
}

// Only remote evidence from this locked call authorizes a base. The tracking
// ref is updated solely for the usual origin/<branch> rebase experience.
export async function remotePushBase(run,branch,defaultBranch=async()=>null) {
  const target=`refs/heads/${branch}`;
  const refs=advertised(await run(['ls-remote','origin','HEAD',target]));
  const tip=refs.get(target);
  if(tip) {
    const fetch=await run(['fetch','--no-tags','--no-recurse-submodules','origin',`+${target}:refs/remotes/origin/${branch}`]);
    if(fetch.code!==0)fail();
    const actual=await run(['rev-parse','--verify','FETCH_HEAD^{commit}']);
    if(actual.code!==0 || actual.stdout.trim()!==tip)fail();
    return {tip,bases:[tip]};
  }

  const listing=await run(['ls-remote','--heads','origin']);
  if(listing.code!==0)fail();
  if(listing.truncated)return strict();
  const heads=advertised(listing);
  if(heads.has(target))fail(); // target appeared during verification
  if(!heads.size)return strict();
  let primary=refs.get('HEAD');
  if(!primary) {
    let name;
    try { name=await defaultBranch(); } catch { return strict(); }
    primary=typeof name==='string' && heads.get(`refs/heads/${name}`);
    if(!primary)return strict();
  }
  const unique=new Map();
  for(const [name,oid] of heads) {
    if(!name.startsWith('refs/heads/'))fail();
    if(!unique.has(oid))unique.set(oid,name);
    if(unique.size>MAX_BASES)return strict();
  }
  if(!unique.has(primary))fail();
  const ids=[primary,...[...unique.keys()].filter(id=>id!==primary)];
  const ns=`refs/mcp-check/${randomBytes(16).toString('hex')}/`;
  const destinations=ids.map((_,i)=>ns+i);
  try {
    const specs=ids.map((id,i)=>`${unique.get(id)}:${destinations[i]}`);
    const fetch=await run(['fetch','--atomic','--no-tags','--no-recurse-submodules','--no-write-fetch-head','--refmap=','origin',...specs]);
    if(fetch.code!==0)fail();
    const fetched=advertised(await run(['for-each-ref','--format=%(objectname)%09%(refname)',ns]));
    if(fetched.size!==ids.length || ids.some((id,i)=>fetched.get(destinations[i])!==id))fail();
    // Git's merged filter includes the tip itself. Compare only verified OIDs,
    // never caller-controlled names or a guessed common ancestor.
    const merged=advertised(await run(['for-each-ref','--merged=HEAD','--format=%(objectname)%09%(refname)',ns]));
    const bases=ids.filter((id,i)=>merged.get(destinations[i])===id);
    return {tip:null,bases};
  } finally {
    for(const ref of destinations) await run(['update-ref','-d',ref]);
  }
}
