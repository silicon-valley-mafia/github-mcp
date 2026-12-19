import {parseRules,exportRules} from './rules-doc.js';
import {compose,evaluate} from './rules-compose.js';
import {codeGuardOf,parseCodeGuard,TIERS} from './profiles.js';

// Only the already authenticated admin route supplies the stored snapshot.
// A pasted document is parsed as text so duplicate JSON keys are still visible.
export function rulesPreview(stored,env,body,now=Date.now()) {
  const tier=TIERS.includes(env.DEFAULT_TIER)?env.DEFAULT_TIER:'read-only';
  const repo=parseRules(body?.document);
  const admin=parseRules(exportRules(stored,tier));
  const sources=[{name:'admin',doc:admin},{name:'repo',doc:repo}];
  const guard=codeGuardOf(stored,env);
  const ids=new Set([...Object.keys(admin.connections),...Object.keys(repo.connections),'unlisted']);
  const rows=[];
  for(const id of ids) {
    const view=compose(sources,id);
    const {tier,enabled,expires_at,calls_per_minute,differences,readOnly}=view;
    const row={id,tier,enabled,expires_at,calls_per_minute,readOnly,differences};
    if(view.conflict){
      const {fields,page,files}=view.conflict;
      const pick=p=>Object.fromEntries(fields.map(k=>[k,p[k]]));
      row.conflict={follow:'page',fields,page:pick(page),file:pick(files[0].row)};
    }
    if(body.tool && typeof body.tool==='string') {
      const verdict=evaluate(view,body.tool,body.arguments??{},now,{codeGuard:parseCodeGuard(guard.spec),codeLocked:guard.lock});
      row.call=verdict.ok?'allowed':`${verdict.source}: ${verdict.code}`;
    }
    rows.push(row);
  }
  return {preview:true,rows};
}

export const panel='<section><h3>Rule sources (preview)</h3><p>Paste a repository rules document to compare it with current profiles. No changes are saved. This checks profile rules only, not live quotas or timed grants.</p><textarea id="rulesDoc" rows="6" aria-label="Repository rules JSON"></textarea> <input id="rulesTool" placeholder="Optional tool name" aria-label="Tool name"> <button type="button" id="rulesPreview">Preview rules</button><aside id="rulesWarning" role="alert" hidden><mark>Rule conflict: the page stays in force. Follow file or follow page? Preview only; choices cannot be saved here.</mark><pre id="rulesVersions"></pre></aside><pre id="rulesResult"></pre></section>';
export const script=`if($('rulesPreview'))$('rulesPreview').onclick=async()=>{
  const result=$('rulesResult');const warning=$('rulesWarning');warning.hidden=true;$('rulesVersions').textContent='';result.textContent='Checking…';
  try {const {s,d}=await api('/admin/api/rules_preview',{document:$('rulesDoc').value,tool:$('rulesTool').value.trim()});
    if(s===200){
      const conflicts=d.rows.filter(r=>r.conflict).map(r=>({id:r.id,...r.conflict}));
      warning.hidden=!conflicts.length;
      $('rulesVersions').textContent=JSON.stringify(conflicts,null,2);
    }
    result.textContent=s===200?JSON.stringify(d.rows,null,2):'Check the rules document and admin session.';
  } catch {result.textContent='Preview unavailable.';}
};`;
