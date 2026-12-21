export async function request(path, data, send = fetch) {
  const options = { credentials: "same-origin", cache: "no-store", headers: { "x-admin": "1" } };
  if (data) {
    options.method = "POST";
    options.headers["content-type"] = "application/json";
    options.body = JSON.stringify(data);
  }
  const response = await send(path, options);
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}
