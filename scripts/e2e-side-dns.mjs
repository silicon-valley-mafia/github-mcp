import {isIPv4} from 'node:net';
import {makeGuardedFetch} from '../runner/net-guard.mjs';
import {isPrivateIp} from '../runner/url-tools.mjs';

// Same resolver as runner/run.sh's Quick Tunnel self-test. Use the original
// fetch, not the MCP router. Never pass any caller headers to the resolver.
export function sideDns(send,request) {
  return origin=>{
    if(!/^https:\/\/[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com$/.test(origin))
      throw Error('Invalid side origin');
    const host=new URL(origin).hostname;
    let connect;
    return async (url,init)=>{
      if(url!==origin+'/status' && url!==origin+'/mcp')throw Error('Invalid side route');
      if(!connect){
        const reply=await send(`https://1.1.1.1/dns-query?name=${host}&type=A`,{
          headers:{accept:'application/dns-json'},redirect:'error',signal:init.signal
        });
        if(!reply.ok){
          await reply.body?.cancel();
          throw Error('Resolver unavailable');
        }
        const parts=[];
        let size=0;
        for await(const part of reply.body){
          size+=part.byteLength;
          if(size>65536)throw Error('Resolver response too large');
          parts.push(part);
        }
        const data=JSON.parse(Buffer.concat(parts,size).toString('utf8'));
        const records=data.Status===0 && Array.isArray(data.Answer)
          ? data.Answer.filter(a=>a.type===1 && a.name?.toLowerCase().replace(/\.$/,'')===host) : [];
        if(!records.length || records.some(a=>!isIPv4(a.data) || isPrivateIp(a.data)))
          throw Object.assign(Error('No public answer'),{code:'ENODATA'});
        // Keep only this discovery's addresses. The HTTPS URL, Host, SNI
        // and certificate identity remain the original tunnel hostname.
        const addresses=records.map(a=>({address:a.data,family:4}));
        connect=makeGuardedFetch({request,resolve(name,_opts,cb){
          if(name!==host)return cb(Error('Unexpected host'));
          cb(null,addresses);
        }});
      }
      return connect(url,init);
    };
  };
}
