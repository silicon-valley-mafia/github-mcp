export function preference(value) {
  return value === "dark" || value === "light" ? value : "system";
}
export function theme(value) {
  try {
    if (value) localStorage.setItem("admin-theme", preference(value));
    return preference(localStorage.getItem("admin-theme"));
  } catch {
    return preference(value);
  }
}
