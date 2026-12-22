export async function request(path, data, send = fetch) {
  const options = { credentials: "same-origin", cache: "no-store", headers: { "x-admin": "1" } };
  if (data) {
    options.method = "POST";
    options.headers["content-type"] = "application/json";
    options.body = JSON.stringify(data);
  }
  const response = await send(path, options);
  if (!response.ok) {
    const error=new Error(String(response.status));
    if(response.status===409 && path==='/admin/api/connection'){
      const d=await response.json().catch(()=>null);
      if(d?.code==='stale' && Array.isArray(d.changed) && !d.changed.length && d.row_rev && d.current)
        error.revisionOnly={profile:d.current,row_rev:d.row_rev};
    }
    throw error;
  }
  return response.json();
}
