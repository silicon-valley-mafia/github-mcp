import { agentActions, agentEdit } from "./agent-edit.js";
import { request } from "../core/api.js";
import { action, element, link, segments } from "../ui/components.js";

function agentLoad(box, path, draw) {
  async function load() {
    box.replaceChildren(element("p", "Loading…", "skeleton"));
    try {
      const data = await request(path);
      if (data.error) throw new Error();
      box.replaceChildren();
      draw(data);
    } catch (error) {
      box.replaceChildren(element("p", error.message === "404" ? "Agent not found" : "Could not load data"), action("Retry", load));
    }
  }
  load();
}

function agentSummary(row) {
  const p = row.profile;
  const box = element("div", "", "card");
  const state = element("span", "", "pill");
  const time = element("p");
  const end = Date.parse(p.expires_at);
  function update() {
    const left = Math.ceil((end - Date.now()) / 6e4);
    state.textContent = row.stopped ? "Stopped" : p.enabled && (row.present || row.oauth) && !(left <= 0) ? "On" : "Off";
    if (p.expires_at) time.textContent = left > 0 ? "Timed · expires in " + left + " min" : "Expired";
  }
  update();
  if (end > Date.now()) {
    const clock = setInterval(() => {
      update();
      if (!box.isConnected || end <= Date.now()) clearInterval(clock);
    }, 6e4);
  }
  box.append(state, element("p", "Level: " + p.tier), element("p", "Repos: " + (p.repos.join(", ") || "No agent restriction")), time);
  if (row.last_used) box.append(element("small", "Last used: " + row.last_used));
  return box;
}

function agentList(box, rows) {
  const label = element("label", "Search agents");
  const search = element("input");
  search.type = "search";
  search.name = "agents";
  label.append(search);
  const results = element("div");
  const count = element("p");
  count.setAttribute("role", "status");
  let filter = "All";
  const cards = rows.map(row => {
    const card = agentSummary(row);
    card.prepend(link(row.profile.label || row.id, "/admin/next/agents/" + encodeURIComponent(row.id)), element("p", row.id));
    results.append(card);
    return card;
  });
  function apply() {
    let total = 0;
    cards.forEach((card, i) => {
      const match = filter === "All" || (filter === "Timed" ? Date.parse(rows[i].profile.expires_at) > Date.now() : card.querySelector(".pill").textContent === filter);
      card.hidden = !match || !card.textContent.toLowerCase().includes(search.value.trim().toLowerCase());
      if (!card.hidden) total++;
    });
    count.textContent = total ? "Agents: " + total : "No matching agents";
  }
  agentActions(box, rows, cards);
  search.oninput = apply;
  box.append(label, segments("Filter agents", ["All", "On", "Off", "Stopped", "Timed"], value => {
    filter = value;
    apply();
  }), count, results);
  apply();
}

function agentSettings(panel, profile) {
  const help = {
    label: "Name shown in the list", enabled: "Allow this agent to connect", tier: "Level of access before tool rules",
    expires_at: "When access ends", allow_tools: "Only these tools", deny_tools: "Blocked tools", repos: "Allowed repositories",
    write_branches: "Branches open to changes", deny_paths: "Protected files", api_rules: "Rules for API requests",
    listing: "Tools shown to the agent", calls_per_minute: "Request limit each minute", oauth_idle_days: "Unused days before sign-out; 0 means never",
    workflow_writes: "Where workflows can change", extra_tokens: "Additional token names", token_choice: "Identity used for requests",
    token_access: "Tokens available for routing", full_app: "App commands: maximum risk level and exceptions", copy_needs_workflows: "Require workflow rights for copies"
  };
  const fields = element("dl");
  for (const [key, note] of Object.entries(help)) {
    const value = profile[key];
    const text = Array.isArray(value) ? value.join(", ") : typeof value === "object" && value ? JSON.stringify(value) : String(value ?? "");
    const name = element("dt", key === "tier" ? "Level" : key.replaceAll("_", " "));
    name.append(element("small", " · " + key + " · " + note));
    fields.append(name, element("dd", text || "Not set"));
  }
  panel.append(fields);
}

function agentDetail(box, row) {
  const encoded = encodeURIComponent(row.id);
  const content = element("div");
  function show(tab) {
    // Replace the target so late usage responses cannot overwrite another tab.
    const panel = element("section", "", "card");
    content.replaceChildren(panel);
    panel.append(element("h3", tab));
    if (tab === "Settings") {
      panel.append(action("Edit", () => agentEdit(box, row, agentDetail)));
      agentSettings(panel, row.profile);
    }
    if (tab === "History") {
      if (!row.history.length) panel.append(element("p", "No earlier versions"));
      for (const entry of row.history) {
        panel.append(element("h4", [entry.at, entry.reason].join(" · ")));
        agentSettings(panel, entry.profile);
      }
    }
    if (tab === "Activity") {
      const usage = element("div");
      usage.setAttribute("aria-live", "polite");
      panel.append(usage);
      agentLoad(usage, "/admin/api/usage?days=7&conn=" + encoded, data => {
        if (data.filter?.conn !== row.id) throw new Error();
        const last = data.series?.points?.filter(point => point.calls).at(-1)?.t;
        usage.append(element("p", data.range?.incomplete ? "7 days · incomplete data" : "Last 7 days"), element("p", "Calls: " + data.totals.calls), element("p", "Refused calls: " + data.totals.refused), element("p", "Last used: " + (row.last_used || last || "Not recorded")));
      });
    }
  }
  box.append(element("h2", row.profile.label || row.id), element("small", "Connection · " + row.id), agentSummary(row), segments("Agent tabs", ["Settings", "Activity", "History"], show), content, link("Edit on the classic page", "/admin/connections#:~:text=" + encoded));
  show("Settings");
}

export function agentsPage() {
  const page = element("section");
  const box = element("div");
  const id = location.pathname.split("/")[4];
  if (id) page.append(link("Back to agents", "/admin/next/agents"));
  page.append(box);
  if (id) agentLoad(box, "/admin/api/connection?id=" + id.split("&").join("%26"), row => agentDetail(box, row));
  else agentLoad(box, "/admin/api/connection?list=1", data => agentList(box, data.rows));
  return page;
}
