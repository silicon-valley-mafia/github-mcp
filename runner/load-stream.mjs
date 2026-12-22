import {readRpc} from '../worker/src/rpc-reader.js';
import {Readable} from 'node:stream';

// Probe without mutating. Once a PUT or commit is attempted, never fall
// back to another write on a lost or malformed reply.
export async function streamUpload(endpoint,key,nextId,args,bytes,send=fetch){
  const ext='io.modelcontextprotocol/files',version='2026-07-28';
  const headers={authorization:`Bearer ${key}`,'x-mcp-test':'1'};
  const _meta={'io.modelcontextprotocol/protocolVersion':version,
    'io.modelcontextprotocol/clientCapabilities':{extensions:{[ext]:{upload:{}}}}};
  async function rpc(method,params={}){
    const id=nextId();
    const r=await send(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(170000),
      headers:{...headers,'content-type':'application/json',accept:'application/json, text/event-stream',
        'mcp-protocol-version':version,'mcp-method':method,...(params.name?{'mcp-name':params.name}:{})},
      body:JSON.stringify({jsonrpc:'2.0',id,method,params:{...params,_meta}})});
    const msg=await readRpc(r,id);
    if(method==='server/discover' && (msg.error?.code===-32601 || r.status===404))return null;
    if(!r.ok||msg.error)throw Error(`load: ${method} failed (HTTP ${r.status})`);
    return msg.result;
  }
  const info=await rpc('server/discover');
  if(!info?.capabilities?.extensions?.[ext]?.upload)return null;
  const file={id:'big',mimeType:'application/octet-stream',size:bytes.length,
    digest:{algorithm:'sha-256',value:Buffer.from(args.expected_sha256,'hex').toString('base64url')}};
  const params={name:'write_binary',arguments:{...args,file}};
  const offer=await rpc('tools/call',params);
  if(offer.isError && offer.content?.[0]?.text?.includes('out-of-band upload is not available here'))return null;
  const target=offer.uploads?.[0];
  if(offer.resultType!=='upload_required'||!offer.requestState||target?.fileId!==file.id||
      target.method!=='PUT'||!/^\/files\/u\/[\w-]+\.[\w-]+$/.test(target.path))
    throw Error('load: invalid upload offer');
  function* chunks(){
    for(let i=0;i<bytes.length;i+=65536)yield bytes.subarray(i,i+65536);
  }
  const put=await send(endpoint+target.path,{method:'PUT',redirect:'error',signal:AbortSignal.timeout(170000),
    headers:{...headers,'content-type':file.mimeType,'content-length':String(bytes.length)},
    body:Readable.from(chunks()),duplex:'half'});
  if(!put.ok)throw Error(`load: upload HTTP ${put.status}`);
  const receipt=await put.json();
  if(receipt.size!==bytes.length||receipt.sha256!==args.expected_sha256)throw Error('load: upload mismatch');
  return async()=>{
    const result=await rpc('tools/call',{...params,requestState:offer.requestState});
    if(result.isError||result.resultType!=='complete')throw Error('load: upload commit failed');
    return JSON.parse(result.content[0].text);
  };
}
