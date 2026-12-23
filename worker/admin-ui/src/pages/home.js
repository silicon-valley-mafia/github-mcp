import { request } from "../core/api.js";
import { element, action, link } from "../ui/components.js";

function section(title) {
  const box = element("section", "", "card");
  box.append(element("h2", title));
  return box;
}

function quota(view) {
  const card = section("Cloudflare daily quota");
  card.id = "quota";
  const toggle = action("Show limits", () => {
    toggle.setAttribute("aria-checked", String(card.classList.toggle("limits")));
  });
  card.classList.add("limits");
  toggle.setAttribute("role", "switch");
  toggle.setAttribute("aria-checked", "true");
  if (view?.rows?.length) {
    const saver = view.saver ? "active" : view.enabled ? "standby" : "off";
    card.append(element("p", "Saver: " + saver + " · resets at 00:00 UTC"), toggle);
    if (view.at) card.append(element("p", new Date(view.at).toISOString()));
    if (view.error) card.append(element("p", "Snapshot incomplete or stale.", "banner"));
    for (const row of view.rows) {
      const metric = element("p", row.label + ": ", "metric");
      metric.append(element("strong", row.used ?? row.state), element("span", " / " + row.limit, "limit"));
      if (row.percent != null) metric.append(" · " + row.percent.toFixed(1) + "%");
      if (row.projected != null) metric.append(" · projected by midnight: " + row.projected);
      card.append(metric);
    }
  } else card.append(element("p", "No snapshot yet. Check analytics settings or wait for cron.", "empty"));
  card.append(link("Edit quota settings", "/admin/server#cf-settings"));
  return card;
}

export function dashboard() {
  const root = element("div");
  if(document.body.dataset.retire==="yes")root.append(element("p","Classic page can be retired - you decide.","banner"));
  const refresh = action("Refresh", load);
  const body = element("div");
  body.setAttribute("aria-live", "polite");
  root.append(body, refresh);
  async function load() {
    refresh.disabled = true;
    body.replaceChildren(element("p", "Loading Home…", "skeleton"));
    try {
      const data = await request("/admin/api/home");
      const tiles = element("div", "", "tiles");
      for (const tile of data.tiles) {
        const anchor = link("", tile.target);
        anchor.append(element("strong", tile.label), element("span", tile.value));
        tiles.append(anchor);
      }
      const inbox = section("Needs you");
      inbox.classList.add("inbox");
      if (!data.alerts.length) inbox.append(element("p", "Nothing needs attention."));
      for (const alert of data.alerts) {
        const item = element("div", alert.text, "metric");
        item.append(element("br"), link(alert.action, alert.target));
        inbox.append(item);
      }
      const recent = section("Recent changes");
      for (const event of data.recent) recent.append(element("p", event.at + " · " + event.what));
      if (!data.recent.length) recent.append(element("p", "No recent changes."));
      const checks = section("Checks");
      checks.append(element("p", data.checks ? new Date(data.checks.at).toISOString() + " · " + data.checks.results.join(", ") : "No cached results."));
      body.replaceChildren(element("span", data.state, "pill"), tiles, inbox, quota(data.cloudflare), recent, checks);
      refresh.textContent = "Refresh";
    } catch (error) {
      if (error.message === "401") location.reload();
      body.replaceChildren(element("p", "Home could not be loaded.", "banner"));
      refresh.textContent = "Retry";
    } finally {
      refresh.disabled = false;
    }
  }
  load();
  return root;
}

function panel(label, id, heading, path, populate) {
  return action(label, async () => {
    const dialog = element("dialog");
    const title = element("h2", heading);
    title.id = id;
    dialog.setAttribute("aria-labelledby", id);
    const cancel = action("Cancel", () => dialog.close());
    const note = element("div", "Loading…");
    note.setAttribute("role", "status");
    const body = element("section");
    dialog.append(title, cancel, note, body);
    dialog.onclose = () => dialog.remove();
    dialog.onkeydown = event => {
      if (event.key !== "Tab") return;
      const controls = [...dialog.querySelectorAll("button:enabled,input:enabled,a")];
      const index = controls.indexOf(document.activeElement);
      event.preventDefault();
      controls[(index + controls.length + (event.shiftKey ? -1 : 1)) % controls.length].focus();
    };
    document.body.append(dialog);
    dialog.showModal();
    async function run(task) {
      const buttons = [...body.querySelectorAll("button,input")];
      for (const button of buttons) button.disabled = true;
      note.textContent = "";
      try {
        await task();
      } catch (error) {
        if (error.message === "401") location.reload();
        note.textContent = error.message === "400" ? "Check the setting." : "Outcome unknown. Check Home before repeating.";
      } finally {
        for (const button of buttons) button.disabled = false;
      }
    }
    await run(async () => {
      const data = await request(path);
      if (dialog.open) populate(body, data, run, note, dialog);
    });
  }, id === "stop-title" ? "danger" : "");
}

function tick(body, text, name, checked) {
  const label = element("label", "", "tick");
  const box = element("input");
  box.type = "checkbox";
  box.name = name;
  box.checked = checked;
  label.append(box, text);
  body.append(label);
  return box;
}

export function stopButton() {
  return panel("Stop", "stop-title", "Emergency stop", "/admin/api/home", (body, data, run, note) => {
    const paused = data.paused;
    body.append(element("p", "Switch off all enabled agents. Calls in progress continue. Changes can take 60 seconds."));
    const commands = tick(body, "Switch off App commands", "commands", data.scope.commands);
    const code = tick(body, "Lock workflows and guarded code", "code", data.scope.code);
    async function save() {
      if (commands.checked !== data.scope.commands || code.checked !== data.scope.code) {
        data.scope = await request("/admin/api/stop-scope", { commands: commands.checked, code: code.checked });
      }
      note.textContent = "Scope saved.";
    }
    function submit(payload) {
      return run(async () => {
        if (payload.action === "stop") {
          await save();
          payload.scope = data.scope;
        }
        await request("/admin/api/stop", payload);
        location.reload();
      });
    }
    body.append(action("Save scope", () => run(save)), action(paused ? "Stop again" : "Stop now", () => submit({ action: "stop", confirm: "stop", again: !!paused }), "danger"));
    if (data.policyFollow) body.append(action("Clear Stop intent", () => run(async () => {
      const d = await request("/admin/api/policy/digests");
      if (!d.stop_intent) { note.textContent = "No unconfirmed Stop intent."; return; }
      if (!confirm("Clear Stop intent from " + d.stop_intent + "? Only after verifying no Stop is running. This does not resume agents.")) return;
      await request("/admin/api/policy/clear-stop", {confirm:"clear-stop",from:d.mode,intent:d.stop_intent,digest:d.kv_digest,prior:d.digest});
      note.textContent = "Stop intent cleared. Agents unchanged.";
    })));
    if (paused) {
      body.append(element("p", "Resume ends the stop. Only ticked agents turn on. App commands and code lock stay as they are."));
      const agents = paused.ids.map(id => tick(body, id, id, true));
      body.append(action("Resume", () => submit({ action: "resume", ids: agents.filter(box => box.checked).map(box => box.name) })));
    }
  });
}

export function sessionButton() {
  const path = "/admin/api/session";
  return panel("Session", "session-title", "Admin session", path, (body, data, run, note, dialog) => {
    const clock = element("strong");
    let end = Date.now() + (data.exp - data.now);
    function updateClock() {
      const left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
      clock.textContent = "Time left: " + Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0");
      if (!left) location.reload();
    }
    updateClock();
    const timer = setInterval(updateClock, 1000);
    dialog.addEventListener("close", () => clearInterval(timer));
    const label = element("label", "Session length in minutes (5–480)");
    const input = element("input");
    input.type = "number";
    input.min = "5";
    input.max = "480";
    input.required = true;
    input.id = "minutes";
    input.name = "minutes";
    input.value = data.minutes;
    label.append(input);
    const edit = link("Edit session length", "#minutes");
    edit.onclick = event => {
      event.preventDefault();
      input.focus();
    };
    body.append(clock, edit, label, action("Save length", () => run(async () => {
      if (!input.reportValidity()) return;
      await request(path, { action: "length", minutes: input.valueAsNumber });
      note.textContent = "Saved for new logins and renewals.";
    })), action("Stay logged in", () => run(async () => {
      const next = await request(path, { action: "stay" });
      end = Date.now() + (next.exp - next.now);
      updateClock();
      note.textContent = "Session renewed.";
    })), action("Log out", () => run(async () => {
      await request("/admin/logout", {});
      location.reload();
    })), action("Log out everywhere", () => run(async () => {
      await request(path, { action: "everywhere" });
      location.reload();
    }), "danger"));
  });
}
