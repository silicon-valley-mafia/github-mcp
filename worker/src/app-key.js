// custom GitHub MCP Worker - GitHub App keys added on the admin page (extra GitHub Apps, next to extra PATs).
// The Worker only checks a new App once (GET /app + GET /app/installations with an App JWT) and stores the key
// encrypted (extra-tokens.js). The runner mints the installation tokens (runner/extra-tokens.mjs).
// GitHub hands out keys as PKCS#1 ("BEGIN RSA PRIVATE KEY"); WebCrypto only imports PKCS#8, so PKCS#1 is wrapped.

const PEM_RE = /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END \1?PRIVATE KEY-----/;

// The key as pasted (real line breaks, "\n" escapes, spaces around): { pem, pkcs1 } or null.
export function normalizePem(text) {
  const s = String(text || "").replace(/\\n/g, "\n").replace(/\r/g, "").trim();
  const m = PEM_RE.exec(s);
  if (!m) return null;
  const body = m[2].replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+=*$/.test(body) || body.length < 200) return null;
  const label = m[1] ? "RSA PRIVATE KEY" : "PRIVATE KEY";
  const lines = body.match(/.{1,64}/g).join("\n");
  return { pem: `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----\n`, pkcs1: !!m[1], der: Uint8Array.from(atob(body), (c) => c.charCodeAt(0)) };
}

function derLen(n) {
  if (n < 0x80) return [n];
  const out = [];
  while (n > 0) { out.unshift(n & 0xff); n >>= 8; }
  return [0x80 | out.length, ...out];
}
const tlv = (tag, bytes) => [tag, ...derLen(bytes.length), ...bytes];
// PrivateKeyInfo { version 0, AlgorithmIdentifier { rsaEncryption, NULL }, OCTET STRING { RSAPrivateKey } }
export function pkcs1ToPkcs8(der) {
  const alg = tlv(0x30, [0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]);
  return new Uint8Array(tlv(0x30, [0x02, 0x01, 0x00, ...alg, ...tlv(0x04, [...der])]));
}

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const b64urlText = (s) => b64url(new TextEncoder().encode(s));

// RS256 App JWT (iat 60 s back, exp 9 min ahead), like runner/token-pool.mjs appJwt.
export async function appJwtWeb(appId, pemText, nowSec = Math.floor(Date.now() / 1000)) {
  const k = normalizePem(pemText);
  if (!k) throw new Error("not a PEM private key");
  const key = await crypto.subtle.importKey("pkcs8", k.pkcs1 ? pkcs1ToPkcs8(k.der) : k.der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const head = b64urlText(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64urlText(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: String(appId) }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

// App ID (digits) or Client ID (Iv1.../Iv23...): both work as the JWT issuer.
export const validAppId = (s) => /^(\d{1,12}|Iv[0-9A-Za-z.]{6,40})$/.test(String(s || ""));

// { slug, name, owner, installations: [login], installs } or { error }.
export async function appFetch(fetchImpl,url,options){
  const response=await fetchImpl(url,{...options,redirect:'manual',signal:AbortSignal.timeout(10000)});
  if(response.status>=300 && response.status<400)throw Error('GitHub App request refused a redirect');
  return response;
}

export async function checkApp(appId, pemText, fetchImpl = fetch, nowSec) {
  let jwt;
  try { jwt = await appJwtWeb(appId, pemText, nowSec); } catch (e) { return { error: `the private key cannot be used (${String((e && e.message) || e).slice(0, 80)})` }; }
  const h = { authorization: "Bearer " + jwt, accept: "application/vnd.github+json", "user-agent": "custom-github-mcp-worker", "x-github-api-version": "2022-11-28" };
  const r = await appFetch(fetchImpl,"https://api.github.com/app", { headers: h });
  if (r.status === 401) return { error: "GitHub rejected the App ID / private key pair (wrong App ID, or a key of another App or a deleted key)" };
  if (r.status !== 200) return { error: `GitHub answered HTTP ${r.status} to GET /app; try again` };
  const a = await r.json().catch(() => ({}));
  const logins = [];
  let installs = 0;
  for (let page = 1; page <= 5; page++) {
    const x = await appFetch(fetchImpl,`https://api.github.com/app/installations?per_page=100&page=${page}`, { headers: h });
    if (x.status !== 200) break;
    const arr = await x.json().catch(() => []);
    if (!Array.isArray(arr)) break;
    installs += arr.length;
    for (const i of arr) if (i && i.account && i.account.login && logins.length < 20) logins.push(String(i.account.login));
    if (arr.length < 100) break;
  }
  return { slug: a && a.slug ? String(a.slug) : null, name: a && a.name ? String(a.name) : null,
    owner: a && a.owner && a.owner.login ? String(a.owner.login) : null, installations: logins, installs };
}
