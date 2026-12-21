import {setTimeout as delay} from 'node:timers/promises';

// Setup only. Never replay a push, transfer, local git operation or deletion.
export class SetupInfraError extends Error {}
export function serverFailure(reply) {
  const text=reply?.result?.content?.map?.(part=>part.text || '').join('\n') || reply?.error?.message || reply?.message || '';
  let body;
  try { body=JSON.parse(text); } catch {}
  for (const status of [reply?.httpStatus,reply?.status,reply?.error?.status,body?.status]) {
    if (/^5\d\d$/.test(String(status))) return Number(status);
  }
  if (!reply?.error && !reply?.result?.isError && !(reply instanceof Error)) return null;
  // Includes the official create_repository error from run 50698333365.
  const status=/(?:\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?|GitHub answered|returned error)\s*[:=]?\s*|\b(?:POST|GET|HEAD)\s+\S+:\s+)(5\d\d)\b/i.exec(text);
  return status ? Number(status[1]) : null;
}
export async function setupCall(label,operation,{sleep=delay,note=()=>{},reconcile}={}) {
  for(let attempt=0;;attempt++) {
    let reply,thrown=false;
    try { reply=await operation(); } catch(error) { reply=error; thrown=true; }
    const status=serverFailure(reply);
    if (!status) { if(thrown) throw reply; return reply; }
    const message=`infra: ${label} HTTP ${status} (attempt ${attempt+1}/4)`;
    note(message);
    if (attempt<3) await sleep(1000 * 2**attempt);
    if (reconcile) {
      const recovered=await reconcile();
      if (recovered) return recovered;
    }
    if (attempt===3) throw new SetupInfraError(message);
  }
}
