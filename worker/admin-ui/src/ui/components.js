import { theme } from "../core/store.js";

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
  anchor.href = path;
  return anchor;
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
export function stopButton() {
  const sheet = element("dialog");
  sheet.setAttribute("aria-labelledby", "stop-title");
  const title = element("h2", "Emergency stop");
  title.id = "stop-title";
  const cancel = action("Cancel", () => sheet.close());
  sheet.append(title, element("p", "Nothing has stopped. Continue on the classic page to switch off enabled agents."), cancel, link("Open Emergency stop", "/admin#stop"));
  document.body.append(sheet);
  sheet.onkeydown = event => {
    if (event.key !== "Tab") return;
    event.preventDefault();
    if (document.activeElement === cancel) sheet.lastElementChild.focus();
    else cancel.focus();
  };
  return action("Stop", () => sheet.showModal(), "danger");
}
