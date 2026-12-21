import { request } from "./core/api.js";
import { routes, route } from "./core/router.js";
import { appearance, stopButton, element, link } from "./ui/components.js";
import { quota } from "./pages/home.js";
import { gallery } from "./pages/gallery.js";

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
  const logout = element("button", "Log out");
  logout.type = "button";
  const notice = element("p", "", "banner");
  notice.setAttribute("role", "status");
  notice.hidden = true;
  logout.onclick = async () => {
    logout.disabled = true;
    notice.hidden = true;
    try {
      await request("/admin/logout", {});
      location.reload();
    } catch (error) {
      if (error.message === "401") location.reload();
      else {
        notice.textContent = "Could not log out. Try again.";
        notice.hidden = false;
      }
    } finally {
      logout.disabled = false;
    }
  };
  const actions = element("div", "", "header-actions");
  actions.append(logout, stopButton());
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
  main.before(header, nav);
  let home;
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
    main.replaceChildren(notice, heading);
    if (componentPage) main.append(gallery());
    else {
      main.append(element("p", summary), link("Use the classic page for this now", classic));
      if (key === "home") {
        home ??= quota();
        main.append(home);
      }
    }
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
