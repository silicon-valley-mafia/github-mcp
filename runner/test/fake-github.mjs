// Test helper (not a test): a small GitHub for the journal drain tests. Several repositories by
// ID, immutable git objects, only a ref update makes staged files visible. Used three ways:
//   in process           - fetchImpl: fake.fetch
//   over loopback HTTP    - await fake.listen() gives the origin
//   across process kills  - openFakeGithub({file}) keeps its whole state in one JSON file
// The request shapes are the ones runner/journal-github.mjs sends through runner/sink-auth.mjs.
import fs from 'node:fs';
import http from 'node:http';

export function openFakeGithub({file=null,token='fixture-only-token-7731',repos={42:'owner/private'},branch='ops/logs'}={}){
  let s;
  if(file && fs.existsSync(file))s=JSON.parse(fs.readFileSync(file,'utf8'));
  else{
    s={serial:0,token,repos:{},commits:{},trees:{},blobs:{},dirs:{},seen:[],script:[],invalid:[]};
    for(const [id,full_name] of Object.entries(repos)){
      const tree=put('trees',{}),sha=put('commits',{tree,parent:null});
      s.repos[id]={id:Number(id),private:true,full_name,refs:{[branch]:sha}};
    }
    save();
  }
  function save(){
    if(!file)return;
    fs.writeFileSync(file+'.tmp',JSON.stringify(s));fs.renameSync(file+'.tmp',file);
  }
  function put(kind,value){const sha=(++s.serial).toString(16).padStart(40,'0');s[kind][sha]=value;return sha;}
  const json=(status,body,headers={})=>[status,Buffer.from(JSON.stringify(body)),{'content-type':'application/json',...headers}];

  function answer(method,url,headers,raw){
    const u=new URL(url,'https://api.github.com'),p=u.pathname,body=raw?JSON.parse(raw):null;
    const auth=new Headers(headers).get('authorization');
    if(auth!=='Bearer '+s.token){s.invalid.push('identity');return json(401,{message:'Bad credentials'});}
    s.seen.push([method,p]);
    // Scripted refusals (rate limits): {method?, path?, status, headers?, message?, times}
    const hit=s.script.find(x=>x.times>0 && (!x.method||x.method===method) && (!x.path||p.includes(x.path)));
    if(hit){hit.times--;return json(hit.status,{message:hit.message??'refused'},hit.headers??{});}
    const m=/^\/repositories\/(\d+)(\/.*)?$/.exec(p),repo=m&&s.repos[m[1]];
    if(!repo)return json(404,{message:'Not Found'});
    const route=m[2]??'';
    if(method==='GET'){
      if(!route)return json(200,{id:repo.id,private:repo.private,full_name:repo.full_name});
      if(route.startsWith('/git/ref/heads/')){
        const sha=repo.refs[decodeURIComponent(route.slice(15))];
        return sha?json(200,{object:{sha}}):json(404,{message:'Not Found'});
      }
      if(route.startsWith('/git/commits/')){
        const c=s.commits[route.slice(13)];return c?json(200,{tree:{sha:c.tree}}):json(404,{});
      }
      if(route.startsWith('/git/trees/')){
        if(u.search)return json(200,{truncated:true,tree:[]});          // a recursive listing is never complete here
        const key=route.slice(11),[treeSha,prefix]=s.dirs[key]??[key,''],map=s.trees[treeSha];
        if(!map)return json(404,{});
        const out=new Map();
        for(const [path,sha] of Object.entries(map)){
          if(!path.startsWith(prefix))continue;
          const rest=path.slice(prefix.length),leaf=rest.split('/')[0];
          if(out.has(leaf))continue;
          out.set(leaf,rest.includes('/')?{path:leaf,sha:put('dirs',[treeSha,prefix+leaf+'/']),type:'tree',mode:'040000'}
            :{path:leaf,sha,type:'blob',mode:'100644'});
        }
        return json(200,{truncated:false,tree:[...out.values()]});
      }
      if(route.startsWith('/contents/')){
        const c=s.commits[u.searchParams.get('ref')];
        if(!c){s.invalid.push('unpinned read');return json(404,{});}
        const blob=s.blobs[s.trees[c.tree][decodeURIComponent(route.slice(10))]];
        return blob===undefined?json(404,{message:'Not Found'}):[200,Buffer.from(blob,'base64'),{'content-type':'application/vnd.github.raw'}];
      }
    }
    if(method==='POST' && route==='/git/blobs')return json(201,{sha:put('blobs',body.content)});
    if(method==='POST' && route==='/git/trees'){
      const map={...s.trees[body.base_tree]};
      for(const e of body.tree)map[e.path]=e.sha;
      return json(201,{sha:put('trees',map)});
    }
    if(method==='POST' && route==='/git/commits')return json(201,{sha:put('commits',{tree:body.tree,parent:body.parents[0]})});
    if(method==='PATCH' && route.startsWith('/git/refs/heads/')){
      const name=decodeURIComponent(route.slice(16));
      if(body.force!==false){s.invalid.push('force');return json(422,{});}
      if(s.commits[body.sha]?.parent!==repo.refs[name])return json(409,{message:'not a fast forward'});
      repo.refs[name]=body.sha;
      return json(200,{object:{sha:body.sha}});
    }
    s.invalid.push(method+' '+p);return json(404,{});
  }
  function handle(method,url,headers,raw){const out=answer(method,url,headers,raw);save();return out;}

  const fake={
    state:s,
    // fetch-compatible, in process
    fetch:async(url,init={})=>{
      const [status,bytes,headers]=handle(init.method??'GET',String(url),init.headers??{},init.body);
      return new Response([204,304].includes(status)?null:bytes,{status,headers});
    },
    async listen(){
      const server=http.createServer(async(req,res)=>{
        try{
          const chunks=[];for await(const c of req)chunks.push(c);
          const [status,bytes,headers]=handle(req.method,req.url,req.headers,Buffer.concat(chunks).toString());
          res.writeHead(status,headers);res.end(bytes);
        }catch{s.invalid.push('fixture');res.writeHead(500);res.end('{}');}
      });
      await new Promise((ok,no)=>server.once('error',no).listen(0,'127.0.0.1',ok));
      fake.close=()=>new Promise(done=>{server.closeAllConnections();server.close(done);});
      return 'http://127.0.0.1:'+server.address().port;
    },
    close:async()=>{},
    refuse(rule){s.script.push({times:1,...rule});save();},
    // What a reader of the branch sees.
    head:(id=42,name=branch)=>s.repos[id].refs[name],
    files(id=42,name=branch){return Object.keys(s.trees[s.commits[s.repos[id].refs[name]].tree]).sort();},
    read(path,id=42,name=branch){
      const blob=s.blobs[s.trees[s.commits[s.repos[id].refs[name]].tree][path]];
      return blob===undefined?null:Buffer.from(blob,'base64').toString();
    },
    commits(id=42,name=branch){let n=-1;for(let c=s.repos[id].refs[name];c;c=s.commits[c].parent)n++;return n;},
  };
  return fake;
}
// A fetchImpl for a client under test: api.github.com goes to the fake (in process, or its origin).
export const toFake=(fake,origin=null)=>async(url,init)=>{
  const u=new URL(url);
  if(u.origin!=='https://api.github.com')throw Error('fixture only');
  return origin?fetch(origin+u.pathname+u.search,init):fake.fetch(url,init);
};
