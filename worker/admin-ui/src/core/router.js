export function routes() {
  return [
    ["home", "Home", "/admin", "Runner health, recent changes and checks will appear here.", "M3 11L12 3L21 11V21H3Z"],
    ["agents", "Agents", "/admin/connections", "Review agent access, settings and activity.", "M4 20V16H20V20M8 4H16V12H8Z"],
    ["access", "GitHub access", "/admin/tokens", "Manage tokens, GitHub Apps and routing.", "M4 10H20V21H4ZM8 10V4H16V10"],
    ["commands", "Commands", "/admin/commands", "Find App commands and review who can run them.", "M3 5L10 12L3 19M12 19H21"],
    ["more", "More", "/admin/server", "Server settings, usage, backups and sign-in options.", "M3 6H21M3 12H21M3 18H21"]
  ];
}
export function route(path) {
  const key = path.split("/")[3];
  return routes().find(row => row[0] === key) || routes()[0];
}
