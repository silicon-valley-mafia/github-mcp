import { request } from "../core/api.js";
import { element, action } from "../ui/components.js";

export function quota() {
  const card = element("section", "", "card");
  const body = element("div");
  body.setAttribute("aria-live", "polite");
  const toggle = action("Show limits", () => {
    const show = toggle.getAttribute("aria-checked") !== "true";
    toggle.setAttribute("aria-checked", String(show));
    card.classList.toggle("limits", show);
  });
  toggle.setAttribute("role", "switch");
  toggle.setAttribute("aria-checked", "true");
  card.classList.add("limits");
  const refresh = action("Refresh", () => load("/admin/api/status"));
  card.append(element("span", "Read only", "pill"), element("h2", "Cloudflare daily quota"), element("p", "UTC day · Refresh loads classic status and may contact GitHub."), body, toggle, refresh);
  async function load(path) {
    refresh.disabled = true;
    body.replaceChildren(element("p", "Loading snapshot…", "skeleton"));
    try {
      const data = await request(path);
      const view = data.cloudflare;
      body.replaceChildren();
      if (!view?.rows?.length) {
        body.append(element("p", "No cached quota. Refresh to check for a snapshot.", "empty"));
      } else {
        if (view.error) body.append(element("p", "Snapshot incomplete or stale.", "banner"));
        if (view.at) body.append(element("p", new Date(view.at).toISOString()));
        for (const row of view.rows) {
          const item = element("p", row.label + ": ", "metric");
          item.append(element("strong", row.used ?? row.state), element("span", " / " + row.limit, "limit"));
          body.append(item);
        }
      }
      refresh.textContent = "Refresh";
    } catch (error) {
      if (error.message === "401") location.reload();
      body.replaceChildren(element("p", "Quota could not be loaded.", "banner"));
      refresh.textContent = "Retry";
    } finally {
      refresh.disabled = false;
    }
  }
  load("/admin/next-data/quota");
  return card;
}
