import {loadLocalRules} from './local-rules.mjs';
import {intersectNames} from '../worker/src/rules-compose.js';
import {parseDenyPaths} from './deny-paths.mjs';

// The Worker already decided. An Actions runner's fixed file can only
// restrict the authenticated, unwrapped call, never replace server policy.
export function machineRules(next,env) {
  const rules=loadLocalRules(env);
  return async(req,res)=>{
    if(req.method!=='POST'||req.url.split('?')[0].replace(/\/+$/,'')!=='/mcp')return next(req,res);
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const raw=Buffer.concat(chunks),headers={...req.headers};
    const replay=()=>next({url:req.url,method:req.method,headers,async *[Symbol.asyncIterator](){yield raw;}},res);
    let msg;try {msg=JSON.parse(raw.toString());} catch {return replay();}
    if(msg?.method!=='tools/call')return replay();
    const id=headers['x-mcp-conn'];
    const verdict=rules.decide(/^[a-f0-9]{16}$/i.test(id??'')?id.toLowerCase():'unlisted',msg);
    const deny=code=>{
      res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify({jsonrpc:'2.0',id:msg.id??null,result:{isError:true,content:[{type:'text',text:`PERMISSION_DENIED (${code}): machine file`}]}}));
    };
    if(verdict.code)return deny(verdict.code);
    const cap=verdict.headers;
    if(msg.params?.name==='server_info' && !headers['x-mcp-info-owner'])
      headers['x-mcp-machine-scope']=cap['x-mcp-tool-scope']||'-';
    if(!cap['x-mcp-info-owner']){
      // Narrow an owner to the machine policy, never replace a restricted
      // connection's own rules with a potentially broader machine file.
      if(msg.params?.name==='server_info' && headers['x-mcp-info-owner']==='1')
        headers['x-mcp-tool-scope']=cap['x-mcp-tool-scope'];
      delete headers['x-mcp-info-owner'];
    }
    if(!cap['x-mcp-workflows'])delete headers['x-mcp-workflows'];
    for(const k of ['x-mcp-read-only','x-mcp-copy-guard','x-mcp-branch-limited'])if(cap[k])headers[k]='1';
    for(const k of ['x-mcp-tokens','x-mcp-token-access'])headers[k]=intersectNames([headers[k]??'*',cap[k]]);
    const pin=cap['x-mcp-token-pin'],prior=headers['x-mcp-token-pin'];
    if(pin!=='auto') {
      if(prior&&prior!=='auto'&&prior!==pin)return deny('token_conflict');
      headers['x-mcp-token-pin']=pin;
    }
    const k='x-mcp-deny-paths';
    if(cap[k])headers[k]=encodeURIComponent(JSON.stringify([...new Set([...parseDenyPaths(headers[k]),...parseDenyPaths(cap[k])])]));
    return replay();
  };
}
