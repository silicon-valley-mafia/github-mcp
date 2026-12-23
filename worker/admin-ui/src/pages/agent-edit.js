import { request } from "../core/api.js";
import { drafts } from "../core/store.js";
import { agentSheet, action, element, segments, chips, reviewBar, undoToast } from "../ui/components.js";

// Keep the classic rf() field order, including strings for numeric text inputs.
export function agentWire(row,values,build,historyAt){
  const csv=value=>String(value??"").split(",").map(item=>item.trim()).filter(Boolean);
  const text=(key,fallback)=>Array.isArray(values[key])?values[key].join(", "):String(values[key]??"").trim()||fallback;
  const app=values.full_app;
  const profile={
    full_app:app&&typeof app==="object"?[String(app.max_risk)].concat(app.allow.map(item=>"+"+item),app.deny.map(item=>"-"+item),app.tokens?["tokens"]:[]).join(" "):text("full_app","off"),
    label:values.label,tier:values.tier,enabled:values.enabled,
    calls_per_minute:String(values.calls_per_minute??"")||null,
    repos:csv(values.repos),write_branches:csv(values.write_branches),deny_paths:csv(values.deny_paths),
    workflow_writes:text("workflow_writes","off"),copy_needs_workflows:values.copy_needs_workflows,
    api_rules:csv(values.api_rules),extra_tokens:text("extra_tokens","default"),token_choice:values.token_choice,
    token_access:text("token_access","default"),listing:values.listing,
    allow_tools:csv(values.allow_tools),deny_tools:csv(values.deny_tools),expires_at:values.expires_at||null,
    oauth_idle_days:row.oauth?values.oauth_idle_days===0?"off":text("oauth_idle_days",null):null
  };
  const body={id:row.id,profile,base:row.profile};
  if(historyAt)body.from_history=historyAt;
  body.page_build=build;
  body.expected_row_rev=row.row_rev??"absent";
  return body;
}

export function agentValues(row,source=row.profile){
  const values={...source};
  for(const key of Object.keys(values)){
    if(Array.isArray(values[key]))values[key]=values[key].join(", ");
  }
  values.full_app=agentWire(row,values,"").profile.full_app;
  if(values.oauth_idle_days===0)values.oauth_idle_days="off";
  return values;
}

function agentDelta(before,after){
  return Object.keys(after).filter(key=>JSON.stringify(before[key])!==JSON.stringify(after[key]));
}

export function agentOff(rows,build){
  if(!rows.length||rows.length>50||new Set(rows.map(row=>row.id)).size!==rows.length)throw new Error("Choose 1 to 50 distinct agents.");
  return rows.map(row=>{
    if(!row.profile.enabled)throw new Error("Select enabled agents only.");
    return agentWire(row,{...agentValues(row),enabled:false},build);
  });
}

function agentMessage(box){
  const status=element("p");
  status.setAttribute("role","status");
  box.append(status);
  return status;
}

async function agentRead(id){
  return request("/admin/api/connection?id="+encodeURIComponent(id));
}

// Single edits and history restores use the same assessment. Never write on a failed check.
async function agentSubmit(body,done,owner,status,stale){
  if(owner.inert)return;
  owner.inert=true;
  status.textContent="Checking changes…";
  let writing=false;
  try{
    const result=await request("/admin/next-data/agent-review",body);
    if(!owner.isConnected||owner.tagName==="DIALOG"&&!owner.open)return;
    status.textContent="";
    if(agentDelta(body.base,result.current).length){
      if(stale)stale(result.current,result.row_rev);
      else status.textContent="Settings changed. Reload before restoring.";
      return;
    }
    if(result.invalid||!agentDelta(result.current,result.after).length){
      status.textContent=result.invalid?(result.invalidReason||"Check workflows, token names, App commands and idle days."):"No changes to save.";
      return;
    }
    if(!["none","info"].includes(result.assessment.level)){
      agentReview([body],done,false,false,stale,result);
      return;
    }
    writing=true;
    status.textContent="Saving…";
    const answer=await request("/admin/api/connection",body);
    if(answer.ok!==true)throw new Error("Unknown");
    done(body,answer.profile);
  }catch(error){
    status.textContent=writing?"Outcome unknown. Check stored settings before repeating.":"Preview unavailable. Nothing saved.";
    if(writing&&["400","401","403","409"].includes(error.message)){
      status.textContent=error.message==="409"?"Settings changed. Reload before saving.":"Save refused. Check settings or reload if outdated.";
      if(stale && error.revisionOnly){
        stale(error.revisionOnly.profile,error.revisionOnly.row_rev);
        status.textContent=revisionNotice;
      }else if(stale&&error.message==="409"){
        try{
          const latest=await agentRead(body.id);
          if(agentDelta(body.base,latest.profile).length)stale(latest.profile,latest.row_rev);
        }catch{}
      }
    }
  }finally{
    owner.inert=false;
  }
}

// The advisory endpoint applies the Worker normalizer and shared assessChange.
// A bulk preview must round-trip every field except enabled without any drift.
export async function agentReview(bodies,done,bulk=false,fresh=false,stale,checked,policyOnly=false){
  const sheet=agentSheet("Review and save");
  const cancel=action("Cancel review",()=>sheet.close());
  sheet.append(cancel);
  cancel.focus();
  const status=agentMessage(sheet);
  status.textContent="Checking changes…";
  let danger=false;
  try{
    for(const body of bodies){
      const result=checked||await request("/admin/next-data/agent-review",body);
      if(!sheet.open)return;
      const {current,after,assessment}=result;
      if(fresh&&result.stored)throw new Error("This ID already exists. Edit the listed agent instead.");
      if(agentDelta(body.base,current).length){
        if(stale){
          sheet.close();
          stale(current,result.row_rev);
          return;
        }
        throw new Error("Settings changed. Reload before reviewing again.");
      }
      if(result.invalid)throw new Error(result.invalidReason||"Check workflows, token names, App commands and idle days.");
      const keys=agentDelta(current,after);
      if(policyOnly && keys.some(key=>key!=="full_app"))throw new Error("Unrelated settings changed. Reload first.");
      if(policyOnly && Number(after.full_app?.max_risk)>=4)danger=true;
      if(bulk&&(keys.join()!=="enabled"||after.enabled!==false))throw new Error("Bulk can only switch agents off.");
      if(!keys.length)throw new Error("No changes to save.");
      sheet.append(element("h3",(after.label||"Agent")+" · "+body.id));
      if(fresh)sheet.append(element("p",after.label+" has "+after.tier+" access to "+(after.repos.join(", ")||"all reachable repositories")+" using "+after.token_access+" tokens once connected."));
      for(const key of keys)sheet.append(element("p",key+": "+JSON.stringify(current[key])+" → "+JSON.stringify(after[key])));
      for(const item of assessment.items){
        if(item.level==="danger")danger=true;
        sheet.append(element("p",item.text,item.level==="danger"?"danger":"banner"));
      }
    }
  }catch(error){
    status.textContent="Preview unavailable. "+error.message;
    return;
  }
  status.textContent=danger?"High risk. Check these permissions carefully.":"Check each change before saving.";
  if(danger)sheet.classList.add("agent-risk");
  const save=action(bulk?"Switch off selected":"Save changes",async()=>{
    save.disabled=true;
    cancel.disabled=true;
    sheet.oncancel=event=>event.preventDefault();
    let completed=0;
    for(const body of bodies){
      status.textContent="Saving "+body.id;
      try{
        const answer=await request("/admin/api/connection",body);
        if(answer.ok!==true)throw new Error("Unknown");
        completed++;
        sheet.append(element("p","Saved: "+body.id));
        if(!bulk){
          sheet.close();
          done(body,answer.profile);
          return;
        }
      }catch(error){
        const refused=["400","401","403","409"].includes(error.message);
        status.textContent=completed+" saved. "+body.id+(error.message==="409"?" changed. Reload before saving.":refused?" refused. Check settings or reload if outdated.":" outcome unknown. Check stored settings before repeating.")+" Remaining rows not attempted.";
        sheet.oncancel=null;
        cancel.disabled=false;
        if(bulk&&completed)sheet.onclose=()=>location.reload();
        if(error.revisionOnly && stale && !bulk){
          const {profile,row_rev}=error.revisionOnly;
          stale(profile,row_rev);
          body.base=profile;
          body.expected_row_rev=row_rev;
          status.textContent=revisionNotice;
          save.disabled=false;
        }else if(error.message==="409"&&stale){
          try{
            const latest=await agentRead(body.id);
            if(sheet.open&&agentDelta(body.base,latest.profile).length){
              sheet.close();
              stale(latest.profile,latest.row_rev);
            }
          }catch{}
        }
        return;
      }
    }
    sheet.close();
    done();
  },danger?"danger":"");
  sheet.append(save);
}

function agentSaved(host,row,body,profile,redraw){
  const status=agentMessage(host);
  status.textContent="Saved. Refreshing…";
  agentRead(row.id).then(latest=>{
    if(agentDelta(profile,latest.profile).length){
      status.textContent="Saved, but the latest settings differ. Reload to check.";
      return;
    }
    host.replaceChildren();
    redraw(host,latest);
    const previous=latest.history[0];
    if(!previous||agentDelta(body.base,previous.profile).length){
      host.prepend(element("p","Saved. Previous version unavailable."));
      return;
    }
    host.prepend(undoToast("Saved "+row.id,()=>{
      const restore=agentWire(latest,agentValues(latest,previous.profile),body.page_build,previous.at);
      agentSubmit(restore,()=>location.reload(),host,agentMessage(host));
    }));
  }).catch(()=>{
    status.textContent="Saved. Reload to see the new settings.";
  });
}

function agentInput(box,key,title,values,changed){
  const label=element("label",title);
  const input=element("input");
  input.name=key;
  input.value=values[key]??"";
  input.oninput=()=>{
    values[key]=input.value;
    if(key==="expires_at"){
      if(!input.value)values[key]=null;
      else if(Number.isFinite(Date.parse(input.value)))values[key]=new Date(input.value).toISOString();
    }
    changed();
  };
  label.append(input);
  box.append(label);
  return input;
}

function agentFields(box,values,keys,changed){
  const options={tier:["read-only","read-write","full"],token_choice:["auto","user","reserve"],listing:["default","prefix","compact","full"]};
  const titles={label:"Name",tier:"Level",repos:"Repositories · empty means all",token_access:"Token names · main, reserve or default",extra_tokens:"Extra token names · default, none or all",full_app:"App commands · off or 1–5 with +allow and -deny patterns",expires_at:"Expiry · ISO date with time zone, or empty",workflow_writes:"Workflow writes · off, on or repositories",oauth_idle_days:"Idle days · off or empty for 30"};
  for(const key of keys){
    const title=titles[key]||key.replaceAll("_"," ");
    if(typeof values[key]==="boolean"){
      const toggle=action(title,()=>{
        values[key]=!values[key];
        toggle.setAttribute("aria-checked",String(values[key]));
        changed();
      });
      toggle.setAttribute("role","switch");
      toggle.setAttribute("aria-checked",String(values[key]));
      box.append(toggle);
    }else if(options[key]){
      const group=segments(title,options[key],choice=>{
        values[key]=choice==="default"?"":choice;
        changed();
      });
      for(const button of group.children)button.setAttribute("aria-pressed",String(button.textContent===(values[key]||"default")));
      box.append(element("strong",title),group);
    }else if(key==="repos"){
      const initial=values.repos.split(",").map(item=>item.trim()).filter(Boolean);
      const picker=chips(initial,picked=>{
        values.repos=[...picked].join(", ");
        changed();
      },initial);
      picker.querySelector("input").name="repos";
      box.append(element("strong",title),picker);
    }else{
      agentInput(box,key,title,values,changed);
    }
  }
}

function agentValid(box,values,status){
  if(box.querySelector("input[name=repos]")?.value.trim()){
    status.textContent="Add or clear the typed repository first.";
    return false;
  }
  if(values.calls_per_minute&&!(Number.isFinite(Number(values.calls_per_minute))&&Number(values.calls_per_minute)>0)){
    status.textContent="Enter a positive call limit or leave it empty.";
    return false;
  }
  if(values.expires_at&&!Number.isFinite(Date.parse(values.expires_at))){
    status.textContent="Enter a valid expiry or clear it.";
    return false;
  }
  return true;
}

const revisionNotice="row changed elsewhere with no visible difference — press Save again";
export function agentEdit(host,row,redraw){
  const sheet=agentSheet("Edit agent");
  let baseline=row;
  drafts.set(sheet,agentValues(row));
  const values=drafts.get(sheet);
  sheet.addEventListener("close",()=>drafts.delete(sheet),{once:true});
  function fields(){
    sheet.replaceChildren(element("h2","Edit "+row.id));
    const status=agentMessage(sheet);
    const initial=agentValues(baseline);
    const review=reviewBar(()=>{
      if(!agentValid(sheet,values,status))return;
      const body=agentWire(baseline,values,document.body.dataset.build);
      agentSubmit(body,(saved,profile)=>{
        sheet.close();
        agentSaved(host,row,saved,profile,redraw);
      },sheet,status,resolve);
    });
    function changed(){
      review.update(agentDelta(initial,values).length);
    }
    const keys=Object.keys(initial).filter(key=>key!=="oauth_idle_days"||row.oauth);
    agentFields(sheet,values,keys,changed);
    sheet.append(action("Discard draft",()=>sheet.close()),review.bar);
    changed();
    sheet.querySelector("button,input").focus();
  }
  function resolve(current,revision){
    const live=agentValues(row,current);
    const pending=agentDelta(agentValues(baseline),live);
    if(!pending.length && revision){
      baseline={...baseline,profile:current,row_rev:revision};
      return;
    }
    sheet.replaceChildren(element("h2","Settings changed elsewhere"));
    sheet.append(element("p","Reload for the latest settings or review each difference below."));
    for(const key of pending){
      const card=element("div");
      const choose=value=>{
        values[key]=value;
        card.remove();
        if(!sheet.querySelector("div")){
          baseline={...row,profile:current,row_rev:revision};
          fields();
        }
      };
      card.append(element("p",key+" · mine: "+JSON.stringify(values[key])+" · current: "+JSON.stringify(live[key])),action("Use current",()=>choose(live[key])),action("Keep mine",()=>choose(values[key])));
      sheet.append(card);
    }
    sheet.append(action("Discard draft",()=>sheet.close()));
  }
  sheet.oncancel=event=>{
    if(agentDelta(agentValues(baseline),values).length){
      event.preventDefault();
      sheet.querySelector("h2").textContent="Draft kept. Choose Discard draft to leave.";
    }
  };
  fields();
}

async function agentWizard(rows){
  const sheet=agentSheet("New agent");
  const status=agentMessage(sheet);
  const area=element("section");
  sheet.append(area,action("Cancel setup",()=>sheet.close()));
  try{
    const {defaults}=await request("/admin/next-data/agent-review");
    if(!sheet.open)return;
    const row={profile:defaults};
    const values=agentValues(row);
    values.tier="read-only";
    const steps=[["Name",["label"]],["Level",["tier"]],["Repositories",["repos"]],["Tokens",["token_access","token_choice","extra_tokens"]]];
    const step=index=>{
      status.textContent="";
      area.replaceChildren(element("h3",steps[index][0]));
      if(!index)agentInput(area,"id","New connection ID · 16 lowercase hex digits, never a secret",row,()=>{});
      agentFields(area,values,steps[index][1],()=>{});
      if(index)area.append(action("Previous",()=>step(index-1)));
      area.append(action(index===3?"Review setup":"Next",()=>{
        if(!values.label.trim()||!/^[a-f0-9]{16}$/.test(row.id)||rows.some(item=>item.id===row.id)){
          status.textContent="Enter a name and a new 16-hex connection ID.";
          return;
        }
        if(!agentValid(area,values,status))return;
        if(index<3){
          step(index+1);
          return;
        }
        const body=agentWire(row,values,document.body.dataset.build);
        agentReview([body],()=>location.assign("/admin/next/agents/"+row.id),false,true);
      }));
      area.querySelector("input,button").focus();
    };
    step(0);
  }catch{
    status.textContent="Could not load default permissions.";
  }
}

export function agentActions(box,rows,cards){
  const selected=new Set();
  const status=agentMessage(box);
  const bulk=action("Review switch off",async()=>{
    if(!selected.size||selected.size>50){
      status.textContent="Choose 1 to 50 enabled agents.";
      return;
    }
    bulk.disabled=true;
    try{
      const details=[];
      for(const id of [...selected])details.push(await agentRead(id));
      if(box.isConnected)agentReview(agentOff(details,document.body.dataset.build),()=>location.reload(),true);
    }catch{
      status.textContent="Cannot preview selection. Check enabled agents and refresh.";
    }finally{
      bulk.disabled=false;
    }
  });
  rows.forEach((row,index)=>{
    if(!row.profile.enabled)return;
    const label=element("label","Select "+row.id,"tick");
    const input=element("input");
    input.type="checkbox";
    input.name="select-"+row.id;
    input.onchange=()=>{
      if(input.checked&&selected.size>=50){
        input.checked=false;
        status.textContent="Maximum 50 agents.";
        return;
      }
      if(input.checked)selected.add(row.id);
      else selected.delete(row.id);
      status.textContent="Selected across filters: "+selected.size;
    };
    label.prepend(input);
    cards[index].append(label);
  });
  box.append(action("New agent",()=>agentWizard(rows)),bulk);
}
