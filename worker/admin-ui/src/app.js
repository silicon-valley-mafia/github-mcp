import { request } from "./core/api.js";
import { routes, route } from "./core/router.js";
import { appearance, element, link } from "./ui/components.js";
import { dashboard, sessionButton, stopButton } from "./pages/home.js";
import * as ui from "./ui/components.js";
import * as store from "./core/store.js";
import { assessChange } from "../../src/assess-change.js";

const shell = document.querySelector("script[type=module]");
const sections = new Map();
function loadSection(name) {
  if (!sections.has(name)) {
    const pending = new Promise((resolve,reject) => {
      const script = document.createElement("script");
      script.nonce = shell.nonce;
      script.shared = {...ui, ...store, request, assessChange};
      script.src = shell.dataset[name];
      script.onload = script.onerror = () => {
        script.remove();
        if (typeof script.mount === "function") resolve(script.mount);
        else reject(new Error("Section unavailable"));
      };
      document.head.append(script);
    });
    sections.set(name,pending);
    pending.catch(() => sections.delete(name));
  }
  return sections.get(name);
}

function section(name, title) {
  const slot = element("div");
  async function show() {
    slot.replaceChildren(element("p","Loading " + title + "…","skeleton"));
    try {
      const mount = await loadSection(name);
      if (slot.isConnected) slot.replaceChildren(mount());
    } catch {
      slot.replaceChildren(element("p","Could not load " + title + "."), ui.action("Retry " + title, show));
    }
  }
  show();
  return slot;
}

function start() {
  const main = document.querySelector("main");
  const choices = appearance();
  const form = document.querySelector("form");
  if (form) {
    main.append(choices);
    form.onsubmit = async event => {
      event.preventDefault();
      const button = form.querySelector("button");
      button.disabled = true;
      try {
        await request("/admin/login", { passcode: form.elements.passcode.value, password: form.elements.password.value });
        location.reload();
      } catch (error) {
        form.querySelector("[role=alert]").textContent = error.message === "429" ? "Too many attempts. Try later." : "Sign-in failed. Check your details.";
        button.disabled = false;
      } finally {
        form.reset();
      }
    };
    return;
  }
  const header = element("header");
  const actions = element("div", "", "header-actions");
  actions.append(sessionButton(), stopButton());
  header.append(element("strong", "github-mcp"), actions);
  const nav = element("nav");
  nav.setAttribute("aria-label", "Admin");
  const sprite = document.querySelector("svg");
  for (const [id, label, , , shape] of routes()) {
    const tab = link(label, "/admin/next/" + id);
    sprite.insertAdjacentHTML("beforeend", "<symbol id='icon-" + id + "' viewBox='0 0 24 24'><path d='" + shape + "'/></symbol>");
    tab.insertAdjacentHTML("afterbegin", "<svg aria-hidden='true'><use href='#icon-" + id + "'/></svg>");
    nav.append(tab);
  }
  const banner=element("aside","","ui-choice");
  const other=document.body.dataset.ui==="new"?"classic":"new";
  const change=ui.action("Make "+other+" the default",async()=>{
    change.disabled=true;
    try { (await loadSection("preference"))(other); }
    catch { change.textContent="Retry default change"; }
    finally { change.disabled=false; }
  });
  banner.append(link("Back to classic","/admin/classic"),change);
  main.before(header, nav, banner);
  function render(moveFocus) {
    const [key, title, classic, summary] = route(location.pathname);
    const componentPage = ["/admin/next/more/components", "/admin/next/more/components/"].includes(location.pathname);
    document.title = (componentPage ? "Components" : title) + " · github-mcp";
    for (const tab of nav.children) {
      if (tab.pathname.endsWith("/" + key)) tab.setAttribute("aria-current", "page");
      else tab.removeAttribute("aria-current");
    }
    const heading = element("h1", componentPage ? "Components" : title);
    heading.tabIndex = -1;
    main.replaceChildren(heading);
    if (componentPage) main.append(section("gallery","Components"));
    else if (key === "home") main.append(dashboard());
    else if (key === "agents") main.append(section("agents",title));
    else if (key === "access") main.append(section("keys",title));
    else if (key === "commands") main.append(section("commands",title));
    else if (key === "more") {
      const pages = {server:"Server settings",signin:"Sign-in",backups:"Backups",checks:"Checks",usage:"Usage",events:"Events"};
      const selected = location.pathname.split("/")[4];
      if (Object.hasOwn(pages,selected)) {
        heading.textContent = pages[selected];
        document.title = pages[selected] + " · github-mcp";
        main.append(link("Back to More","/admin/next/more"),section(selected,pages[selected]));
      } else {
        for (const [id,label] of Object.entries(pages)) {
          const row = element("section","","card");
          row.append(link(label,"/admin/next/more/"+id));
          main.append(row);
        }
        main.append(link("Classic server settings",classic));
      }
    } else main.append(element("p", summary), link("Use the classic page for this now", classic));
    main.append(choices);
    if (moveFocus) {
      window.scrollTo(0, 0);
      heading.focus();
    }
  }
  nav.onclick = event => {
    const tab = event.target.closest("a");
    if (!tab || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (tab.pathname !== location.pathname) {
      history.pushState(null, "", tab.pathname);
      render(true);
    }
  };
  window.addEventListener("popstate", () => render(true));
  render(false);
}
start();
