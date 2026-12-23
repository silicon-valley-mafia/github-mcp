import test from 'node:test';
import assert from 'node:assert/strict';
import {makeFullAppTool} from '../full-app-tool.mjs';
import {runWithContext} from '../call-context.mjs';

test('6j: only a verified public target permits fork/template edits below 5',async()=>{
  for(const visibility of ['private','internal','public','unknown'])for(const risk of [3,4,5]){
    const calls=[];
    const run=makeFullAppTool({env:{FULL_APP_TOOL:'on',FULL_APP_NAME:'app',FULL_APP_MAX_RISK:risk,ALLOWED_OWNERS:'demo'},
      appTokens:{fullAppToken:async()=>({token:'fixture',account:'demo'})},fetchImpl:async(url,o)=>{
        assert.equal(o.redirect,'manual');assert.equal(url,'https://api.github.com/repos/demo/r');
        calls.push(o.method);
        if(o.method==='GET')return visibility==='unknown'?new Response(null,{status:404}):Response.json({visibility,private:visibility!=='public'});
        return Response.json({ok:true});
      }}).tools.full_app;
    const args={command:'update-a-repository',params:{owner:'demo',repo:'r'},body:{is_template:true,allow_forking:true}};
    if(risk===5||visibility==='public'){
      const result=await run(args);assert.equal(result.risk,visibility==='public'?3:5);
      assert.deepEqual(calls,['GET','PATCH']);
    }else{
      await assert.rejects(run(args),/risk 5/);assert.deepEqual(calls,['GET']);
    }
  }
});
test('6j: template destination must pass the runner deployment allow-list before minting',async()=>{
  const run=makeFullAppTool({env:{FULL_APP_TOOL:'on',FULL_APP_NAME:'app',ALLOWED_OWNERS:'demo'}}).tools.full_app;
  await runWithContext({workflows:true},()=>assert.rejects(run({command:'create-a-repository-using-a-template',
    params:{template_owner:'demo',template_repo:'r'},body:{owner:'outside',name:'new'}}),/ALLOWED_OWNERS/));
});
