import { theme } from "../core/store.js";
import { request } from "../core/api.js";

export function element(tag, text = "", kind = "") {
  const node = document.createElement(tag);
  node.className = kind;
  node.textContent = text;
  return node;
}
export function action(text, handler, kind = "") {
  const button = element("button", text, kind);
  button.type = "button";
  button.onclick = handler;
  return button;
}
export function link(text, path) {
  const anchor = element("a", text);
  // Explicit classic actions must not redirect back to this same section.
  anchor.href = document.body.dataset.ui==="new" && /^\/admin\/(?:apps|commands|connections|tokens|server|maintenance|usage)(?:#|$)/.test(path)
    ? path.replace("/admin/","/admin/classic/") : path;
  return anchor;
}
export function uiSwitch(settings=false) {
  const current=document.body.dataset.ui || "classic";
  const box=element("aside","","ui-choice");
  const select=element("select");
  if(settings) {
    const label=element("label","ADMIN_UI · Default admin page");
    select.name="ADMIN_UI";
    for(const mode of ["classic","new"])select.append(element("option",mode));
    select.value=current;
    label.append(select);
    box.append(label,element("p","Choose where admin bookmarks open. Both pages stay available."));
  } else box.append(link("Back to classic","/admin/classic"));
  const other=current==="new"?"classic":"new";
  box.append(action(settings?"Review default":"Make "+other+" the default",()=>{
    const choice=settings?select.value:other;
    const sheet=agentSheet("Review and save");
    const cancel=action("Cancel",()=>sheet.close());
    const save=action("Save default",async()=>{
      save.disabled=cancel.disabled=true;
      sheet.oncancel=event=>event.preventDefault();
      try {
        const answer=await request("/admin/next-data/settings",{ADMIN_UI:choice});
        if(!answer.ok)throw Error();
        location.assign(choice==="new"?location.pathname:"/admin/classic");
      } catch {
        sheet.append(element("p","Save unconfirmed. Reload to check the default."));
        cancel.disabled=false;
        sheet.oncancel=null;
      }
    });
    sheet.append(element("p",`Default admin page: ${current} → ${choice}. This affects all admin bookmarks. No restart or new login.`),cancel,save);
    cancel.focus();
  }));
  return box;
}
export function appearance() {
  const group = element("div", "", "choices");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Appearance");
  const toast = element("div", "", "toast");
  toast.setAttribute("role", "status");
  document.body.append(toast);
  let timer;
  function apply(mode) {
    document.documentElement.dataset.theme = mode;
    for (const child of group.children) child.setAttribute("aria-pressed", String(child.value === mode));
  }
  for (const mode of ["system", "light", "dark"]) {
    const button = action(mode, () => {
      apply(theme(mode));
      toast.textContent = "Appearance: " + mode;
      clearTimeout(timer);
      timer = setTimeout(() => {
        toast.textContent = "";
      }, 2400);
    });
    button.value = mode;
    group.append(button);
  }
  apply(theme());
  return group;
}

export function segments(label, options, select) {
  const segmentGroup = element("div", "", "choices");
  segmentGroup.setAttribute("role", "group");
  segmentGroup.setAttribute("aria-label", label);
  for (const option of options) {
    const segment = action(option, () => {
      for (const sibling of segmentGroup.children) sibling.setAttribute("aria-pressed", String(sibling === segment));
      select(option);
    });
    segment.setAttribute("aria-pressed", String(segmentGroup.children.length === 0));
    segmentGroup.append(segment);
  }
  return segmentGroup;
}

export function chips(options, changed, initial = []) {
  const picker = element("div", "", "chip-picker");
  const label = element("label", "Search or type a label");
  const search = element("input");
  search.type = "search";
  label.append(search);
  const candidates = element("div", "", "chip-row");
  const selected = element("ul", "", "chip-row");
  selected.setAttribute("aria-label", "Selected labels");
  const picked = new Set();
  const feedback = element("p");
  feedback.setAttribute("role", "status");
  function add(value) {
    if (!value || picked.has(value)) return;
    picked.add(value);
    const chip = element("li");
    const remove = action("Remove " + value, () => {
      picked.delete(value);
      chip.remove();
      search.oninput();
      feedback.textContent = "Removed " + value;
      changed(picked);
      search.focus();
    });
    chip.append(remove);
    selected.append(chip);
    search.value = "";
    feedback.textContent = "Added " + value;
    changed(picked);
    search.oninput();
    search.focus();
  }
  for (const candidate of options) candidates.append(action(candidate, () => add(candidate)));
  const addTyped = action("Add typed label", () => add(search.value.trim()));
  search.oninput = () => {
    const term = search.value.trim().toLowerCase();
    for (const choice of candidates.children) choice.hidden = !choice.textContent.toLowerCase().includes(term) || picked.has(choice.textContent);
    addTyped.disabled = !term;
  };
  search.onkeydown = event => {
    if (event.key === "Enter") {
      event.preventDefault();
      add(search.value.trim());
    }
  };
  search.maxLength = 256;
  for (const value of initial) add(value);
  search.oninput();
  picker.append(label, candidates, addTyped, selected, feedback);
  return picker;
}

export function undoToast(message, undo) {
  const box = element("div", "", "undo-toast");
  const status = element("span", message);
  status.setAttribute("role", "status");
  box.append(status, action("Undo", () => {
    undo();
    box.remove();
  }));
  return box;
}

export function reviewBar(review) {
  const bar = element("aside", "", "review-bar");
  const count = element("span");
  count.setAttribute("role", "status");
  bar.append(count, action("Review and save", review));
  function update(total) {
    count.textContent = total + (total === 1 ? " change" : " changes");
    bar.hidden = total === 0;
  }
  update(0);
  return { bar, update };
}

export function demoStates() {
  const card = element("section", "", "card");
  const loading = element("p", "Loading example…", "skeleton");
  loading.setAttribute("role", "status");
  const empty = element("p", "Nothing to show.", "empty");
  const result = element("p", "Example failed to load.", "banner");
  result.setAttribute("role", "status");
  const retry = action("Retry example", () => {
    result.textContent = "Example loaded.";
  });
  const demoSwitch = action("Show example details", () => {
    const checked = demoSwitch.getAttribute("aria-checked") === "true";
    demoSwitch.setAttribute("aria-checked", String(!checked));
    empty.hidden = checked;
  });
  demoSwitch.setAttribute("role", "switch");
  demoSwitch.setAttribute("aria-checked", "true");
  card.append(element("h2", "Example states"), loading, empty, result, retry, demoSwitch);
  return card;
}

export function agentSheet(title){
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
