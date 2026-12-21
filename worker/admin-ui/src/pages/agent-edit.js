import { request } from "../core/api.js";
import { action, element, segments, chips, reviewBar, undoToast } from "../ui/components.js";

// Keep the classic rf() field order, including strings for numeric text inputs.
export function agentWire(row,values,build,historyAt){
  const csv=value=>String(value??"").split(",").map(item=>item.trim()).filter(Boolean);
  const text=(key,fallback)=>String(values[key]??"").trim()||fallback;
  const app=values.full_app;
  const profile={
    full_app:app&&typeof app==="object"?[String(app.max_risk),...app.allow.map(item=>"+"+item),...app.deny.map(item=>"-"+item),...app.tokens?["tokens"]:[]].join(" "):text("full_app","off"),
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

function agentSheet(title){
  const sheet=element("dialog");
  sheet.setAttribute("aria-label",title);
  sheet.append(element("h2",title));
  sheet.onclose=()=>sheet.remove();
  sheet.onkeydown=event=>{
    if(event.key!=="Tab")return;
    const nodes=[...sheet.querySelectorAll("button:enabled,input:enabled")].filter(node=>node.getClientRects().length);
    const first=nodes[0];
    const last=nodes.at(-1);
    if(first&&document.activeElement===(event.shiftKey?first:last)){
      event.preventDefault();
      (event.shiftKey?last:first).focus();
    }
  };
  document.body.append(sheet);
  sheet.showModal();
  return sheet;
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

// The advisory endpoint applies the Worker normalizer and shared assessChange.
// A bulk preview must round-trip every field except enabled without any drift.
async function agentReview(bodies,done,bulk=false,fresh=false,stale){
  const sheet=agentSheet("Review and save");
  const cancel=action("Cancel review",()=>sheet.close());
  sheet.append(cancel);
  cancel.focus();
  const status=agentMessage(sheet);
  status.textContent="Checking changes…";
  let danger=false;
  try{
    for(const body of bodies){
      const result=await request("/admin/next-data/agent-review",body);
      if(!sheet.open)return;
      const {current,after,assessment}=result;
      if(fresh&&result.stored)throw new Error("This ID already exists. Edit the listed agent instead.");
      if(agentDelta(body.base,current).length){
        if(stale){
          sheet.close();
          stale(current);
          return;
        }
        throw new Error("Settings changed. Reload before reviewing again.");
      }
      if(result.invalid)throw new Error("Check workflows, token names, App commands and idle days.");
      const keys=agentDelta(current,after);
      if(bulk&&(keys.join()!=="enabled"||after.enabled!==false))throw new Error("Bulk can only switch agents off.");
      if(!keys.length)throw new Error("No changes to save.");
      sheet.append(element("h3",(after.label||"Agent")+" · "+body.id));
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
        status.textContent=completed+" saved. "+body.id+(refused?" refused. Check settings or reload if outdated.":" outcome unknown. Check stored settings before repeating.")+" Remaining rows not attempted.";
        sheet.oncancel=null;
        cancel.disabled=false;
        if(bulk&&completed)sheet.onclose=()=>location.reload();
        if(error.message==="409"&&stale){
          try{
            const latest=await agentRead(body.id);
            if(sheet.open&&agentDelta(body.base,latest.profile).length){
              sheet.close();
              stale(latest.profile);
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

function agentSaved(host,row,body,profile){
  const status=agentMessage(host);
  status.textContent="Saved. Refreshing…";
  agentRead(row.id).then(latest=>{
    if(agentDelta(profile,latest.profile).length){
      status.textContent="Saved, but the latest settings differ. Reload to check.";
      return;
    }
    host.replaceChildren();
    agentDetail(host,latest);
    const previous=latest.history[0];
    if(!previous||agentDelta(body.base,previous.profile).length){
      host.prepend(element("p","Saved. Previous version unavailable."));
      return;
    }
    host.prepend(undoToast("Saved "+row.id,()=>{
      const restore=agentWire(latest,agentValues(latest,previous.profile),body.page_build,previous.at);
      agentReview([restore],()=>location.reload());
    }));
  }).catch(()=>{
    status.textContent="Saved. Reload to see the new settings.";
  });
}
