// Deploy-time inventory only. Do not print account identifiers, script names or responses.
import {pathToFileURL} from 'node:url';
export async function countTriggers(env, send=fetch) {
  const base='https://api.cloudflare.com/client/v4/accounts/'+encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID)+'/workers/scripts';
  async function get(path) {
    const r=await send(base+path,{headers:{authorization:'Bearer '+env.CLOUDFLARE_API_TOKEN},redirect:'error',signal:AbortSignal.timeout(6000)});
    if(!r.ok) throw Error('unavailable');
    const body=await r.json();
    if(!body.success) throw Error('incomplete');
    return body;
  }
  let total=0;
  for(let page=1;page<=20;page++) {
    const list=await get('?page='+page+'&per_page=100');
    for(const script of list.result) {
      if(!script.id) throw Error('missing script');
      const {result}=await get('/'+encodeURIComponent(script.id)+'/schedules');
      if(!Array.isArray(result?.schedules)) throw Error('incomplete');
      total+=result.schedules.length;
    }
    if(page >= (list.result_info?.total_pages ?? 1)) return total;
  }
  throw Error('incomplete');
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const n=await countTriggers(process.env);
    console.log(`${n>=5?'::warning::':'::notice::'}Cloudflare Free cron triggers: ${n}/5 account-wide. Quota collection adds none.`);
  } catch { console.warn('::warning::Cannot count account cron triggers; check Workers Scripts:Read. No new trigger requested.'); }
}
