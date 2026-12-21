import { request } from "./core/api.js";
import { routes, route } from "./core/router.js";
import { appearance, stopButton, element, link } from "./ui/components.js";
import { quota } from "./pages/home.js";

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
        form.querySelector("p").textContent = error.message === "429" ? "Too many attempts. Try later." : "Sign-in failed. Check your details.";
        button.disabled = false;
      } finally {
        form.reset();
      }
    };
    return;
  }
  const [key, title, classic, summary] = route(location.pathname);
  document.title = title + " · github-mcp";
  const header = element("header");
  header.append(element("strong", "github-mcp"), stopButton());
  const nav = element("nav");
  nav.setAttribute("aria-label", "Admin");
  const sprite = document.querySelector("svg");
  for (const [id, label, , , shape] of routes()) {
    const tab = link(label, "/admin/next/" + id);
    if (id === key) tab.setAttribute("aria-current", "page");
    sprite.insertAdjacentHTML("beforeend", "<symbol id='icon-" + id + "' viewBox='0 0 24 24'><path d='" + shape + "'/></symbol>");
    tab.insertAdjacentHTML("afterbegin", "<svg aria-hidden='true'><use href='#icon-" + id + "'/></svg>");
    nav.append(tab);
  }
  main.before(header, nav);
  main.append(element("h1", title), element("p", summary), link("Use the classic page for this now", classic));
  if (key === "home") main.append(quota());
  main.append(choices);
}
start();
