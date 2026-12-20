// Never derive a permission decision from mutable session tracking refs.
// Fetch for object availability and the usual origin/<branch> rebase UX,
// but use only object IDs advertised by the server in this locked call.
export async function remotePushBase(run,branch) {
  const target=`refs/heads/${branch}`;
  const fail=()=>{throw Error('git_push: cannot verify remote target or default branch; nothing pushed');};
  const reply=await run(['ls-remote','origin','HEAD',target]);
  if(reply.code!==0 || reply.truncated) fail();
  const refs=new Map();
  for(const line of reply.stdout.split(/\r?\n/)) {
    if(!line)continue;
    const match=/^([0-9a-f]{40}(?:[0-9a-f]{24})?)\t([^\s]+)$/.exec(line);
    if(!match || /^0+$/.test(match[1]) || refs.has(match[2]))fail();
    refs.set(match[2],match[1]);
  }
  const tip=refs.get(target), base=tip || refs.get('HEAD');
  if(!base) {
    // An unborn empty remote has no default tip: check every path instead.
    const all=await run(['ls-remote','origin']);
    if(all.code!==0 || all.truncated || all.stdout.trim())fail();
    return {tip:null,base:null};
  }
  const fetch=await run(['fetch','--no-tags','--no-recurse-submodules','origin',tip ? `+${target}:refs/remotes/origin/${branch}` : 'HEAD']);
  if(fetch.code!==0)fail();
  const actual=await run(['rev-parse','--verify','FETCH_HEAD^{commit}']);
  if(actual.code!==0 || actual.stdout.trim()!==base)fail();
  return {tip,base};
}
