// Remote evidence only. The tracking ref is updated for rebase convenience,
// never used to authorize a push. A missing default means a full-tree check.
function fail() { throw Error('git_push: cannot verify remote target or default branch; nothing pushed'); }
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
function advertised(reply) {
  if(reply.code!==0 || reply.truncated) fail();
  const refs=new Map();
  for(const line of reply.stdout.split(/\r?\n/)) {
    if(!line)continue;
    const [sha,name,...extra]=line.split('\t');
    if(!oid.test(sha) || /^0+$/.test(sha) || !name || extra.length || refs.has(name))fail();
    refs.set(name,sha);
  }
  return refs;
}

export async function remotePushBase(run,branch,defaultBranch=async()=>null,privateRef=null) {
  const target=`refs/heads/${branch}`;
  const refs=advertised(await run(['ls-remote','origin','HEAD',target]));
  const tip=refs.get(target) || null;
  let source=tip ? target : 'HEAD';
  let base=refs.get(source);
  if(!base) {
    let name;
    try { name=await defaultBranch(); } catch { name=null; }
    if(typeof name==='string' && name) {
      source=`refs/heads/${name}`;
      base=advertised(await run(['ls-remote','--heads','origin',source])).get(source);
    }
    if(!base)return {tip:null,base:null};
  }
  const spec=privateRef ? `+${source}:${privateRef}` : tip ? `+${target}:refs/remotes/origin/${branch}` : source;
  const fetch=await run(['fetch','--no-tags','--no-recurse-submodules',...(privateRef?['--refmap=','--filter=blob:none']:[]),'origin',spec]);
  if(fetch.code!==0)fail();
  const actual=await run(['rev-parse','--verify',`${privateRef || 'FETCH_HEAD'}^{commit}`]);
  if(actual.code!==0 || actual.truncated || actual.stdout.trim()!==base)fail();
  return {tip,base};
}

export async function defaultMergeBase(run,base,ref='HEAD') {
  const r=await run(['merge-base',base,ref]);
  if(r.code===1 && !r.stdout.trim())return null;
  if(r.code!==0 || r.truncated || !oid.test(r.stdout.trim()))fail();
  return r.stdout.trim();
}
