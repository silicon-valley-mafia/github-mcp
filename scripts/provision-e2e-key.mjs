import {randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {appJwt} from '../runner/token-pool.mjs';

// Use the runner's App signer, but request only this repository and Secrets
// write. Neither generated value nor installation token crosses a step boundary.
export async function provision(env,{send=fetch,sign=appJwt,run=spawnSync,random=randomBytes}={}){
  const repo=env.GITHUB_REPOSITORY;
  if(env.GITHUB_REF!=='refs/heads/main' || !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
     !env.GH_APP_ID || !env.GH_APP_PRIVATE_KEY)throw Error('Missing provisioning configuration');
  const api=(path,token,body)=>send('https://api.github.com'+path,{
    method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{authorization:`Bearer ${token}`,accept:'application/vnd.github+json','content-type':'application/json'},
    body:body?JSON.stringify(body):undefined
  });
  const jwt=sign(env.GH_APP_ID,env.GH_APP_PRIVATE_KEY);
  let installation=env.GH_APP_INSTALLATION_ID;
  if(!installation){
    const r=await api(`/repos/${repo}/installation`,jwt);
    if(!r.ok)throw Error('App installation unavailable');
    installation=(await r.json()).id;
  }
  if(!/^\d+$/.test(installation))throw Error('Invalid installation');
  const r=await api(`/app/installations/${installation}/access_tokens`,jwt,{
    repositories:[repo.split('/')[1]],permissions:{secrets:'write'}
  });
  if(!r.ok)throw Error('App permission unavailable');
  const {token}=await r.json();
  if(!token)throw Error('No installation token');
  const existing=await api(`/repos/${repo}/actions/secrets/E2E_TUNNEL_KEY`,token);
  if(existing.status===200)return 'already configured; not overwritten';
  if(existing.status!==404)throw Error('Could not verify existing secret');
  const result=run('gh',['secret','set','E2E_TUNNEL_KEY','--repo',repo],{
    env:{PATH:env.PATH,HOME:env.HOME,GH_TOKEN:token,GH_PROMPT_DISABLED:'1'},
    input:random(32).toString('hex'),stdio:['pipe','ignore','ignore'],timeout:30000
  });
  if(result.status!==0)throw Error('Could not store repository secret');
  return 'created; deploy the Worker and start a fresh runner';
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try {console.log(await provision(process.env))}
  catch {console.error('Provisioning failed. Check App installation and Secrets write, or use the owner procedure in docs/CI.md.');process.exitCode=1}
}
