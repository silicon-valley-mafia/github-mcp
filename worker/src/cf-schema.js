// No account data or credentials in schema results. Resolve wrappers rather than
// depending on generated Cloudflare type names or fetching the entire schema.
const ref='name ofType { name ofType { name ofType { name ofType { name } } } }';
const unwrap=t=>t?.name || (t?.ofType && unwrap(t.ofType));
const field=(type,name)=>type?.fields?.find(x=>x.name===name);
const spec={objects:['durableObjectsInvocationsAdaptiveGroups',['requests']],sql:['durableObjectsPeriodicGroups',['rowsRead','rowsWritten']]};
export async function inspectDO(ask) {
  const steps=inspection();
  let step=steps.next();
  while(!step.done)step=steps.next(await ask(step.value));
  return step.value;
}

// Each query depends on type names in the previous answer. Cron can advance
// one step per sample without spending separate Analytics requests.
function* inspection() {
  const types=new Map();
  function* load(names,withArgs=false) {
    const list=[...new Set(names.filter(Boolean))];
    if(!list.length)return;
    if(list.some(x=>!/^[_A-Za-z][_A-Za-z0-9]*$/.test(x)))throw Error('invalid type');
    const data=yield 'query QuotaTypes { '+list.map((name,i)=>`t${i}:__type(name:"${name}"){ fields { name type { ${ref} } ${withArgs?`args {name type {${ref}}}`:''} } inputFields { name type { ${ref} } } }`).join(' ')+' }';
    list.forEach((name,i)=>{if(!data?.['t'+i])throw Error('incomplete schema');types.set(name,data['t'+i]);});
  }
  const root=yield `query QuotaRoot { __schema { queryType { fields { name type { ${ref} } } } } }`;
  const viewer=unwrap(field(root?.__schema?.queryType,'viewer')?.type);
  if(!viewer) throw Error('schema unavailable');
  yield* load([viewer]);
  const account=unwrap(field(types.get(viewer),'accounts')?.type);
  if(!account)throw Error('schema unavailable');
  yield* load([account],true);
  const groups=Object.entries(spec).map(([kind,[name,sums]])=>{
    const f=field(types.get(account),name);
    return {kind,sums,group:unwrap(f?.type),filter:unwrap(f?.args?.find(x=>x.name==='filter')?.type)};
  });
  yield* load(groups.flatMap(g=>[g.group,g.filter]));
  const child=(g,name)=>unwrap(field(types.get(g.group),name)?.type);
  yield* load(groups.flatMap(g=>[child(g,'sum'),child(g,'dimensions')]));
  const result={};
  for(const g of groups) {
    const inputs=types.get(g.filter)?.inputFields||[];
    const input=name=>inputs.find(x=>x.name===name);
    const range=[['datetime_geq','datetime_lt'],['datetime_geq','datetime_leq'],['date_geq','date_leq'],['date_gt','date_leq']].find(pair=>pair.every(input));
    const sums=g.sums.filter(name=>field(types.get(child(g,'sum')),name));
    const scalar=range && unwrap(input(range[0]).type);
    const script=!!field(types.get(child(g,'dimensions')),'scriptName');
    result[g.kind]=range && sums.length && /^[_a-zA-Z][_a-zA-Z0-9]*$/.test(scalar||'') ? {range,scalar,sums,script} : null;
  }
  return result;
}

// Retain only the field names/types used by inspection, never account data.
const needed=new Set(['viewer','accounts',...Object.values(spec).map(([name])=>name),
  'sum','dimensions','scriptName','requests','rowsRead','rowsWritten',
  'datetime_geq','datetime_lt','datetime_leq','date_geq','date_leq','date_gt']);
function project(list=[]) {
  return list.filter(f=>needed.has(f.name)).map(f=>({name:f.name,type:{name:unwrap(f.type)},
    args:f.args?.filter(a=>a.name==='filter').map(a=>({name:a.name,type:{name:unwrap(a.type)}}))}));
}
export function schemaStep(state) {
  const steps=inspection();
  let step=steps.next();
  for(const answer of state.steps||[])step=steps.next(answer);
  return {
    selection:step.value.slice(step.value.indexOf('{')+1,-1),
    accept(data){
      const answer={};
      if(data.__schema) answer.__schema={queryType:{fields:project(data.__schema.queryType?.fields)}};
      for(const [alias,t] of Object.entries(data))if(/^t\d+$/.test(alias)&&t)
        answer[alias]={fields:project(t.fields||[]),inputFields:project(t.inputFields||[])};
      const next=steps.next(answer);
      if(next.done){state.schema=next.value;delete state.steps;}
      else state.steps=[...(state.steps||[]),answer];
    }
  };
}
