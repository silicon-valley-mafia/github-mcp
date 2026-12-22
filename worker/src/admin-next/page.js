import { assets } from './assets.gen.js';

function url({ name, hash }) {
  return '/admin/assets/' + name.replace('.', `.${hash}.`);
}

export function nextAsset(path) {
  const asset = assets.find(item => url(item) === path);
  if (!asset) return null;
  return new Response(asset.body, { headers: {
    'Content-Type': asset.type + '; charset=utf-8',
    'Cache-Control': 'private, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff'
  } });
}

export function nextPage(signedIn, mode, nonce, build = '', newUi = false, retire = false) {
  const safeBuild = String(build).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll("'", '&#39;');
  const js = assets.find(asset => asset.name === 'app.js');
  const css = assets.find(asset => asset.name === 'app.css');
  const chunks = signedIn ? assets.filter(asset => asset.type === 'text/javascript' && asset !== js)
    .map(asset => `data-${asset.name.split('.')[0]}="${url(asset)}"`).join(' ') : '';
  const required = mode === 'both' ? 'required' : '';
  const login = `<main class="login"><h1>Sign in to github-mcp</h1>
    <form method="post" class="card">
    <p>${required ? 'Enter both credentials.' : 'Enter either credential.'}</p>
    <label>Passcode<input name="passcode" type="password" autocomplete="one-time-code" ${required}></label>
    <label>Master password<input name="password" type="password" autocomplete="current-password" ${required}></label>
    <button>Sign in</button><p role="alert"></p></form></main>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="robots" content="noindex"><title>github-mcp admin</title>
    <script nonce="${nonce}">try{const mode=localStorage.getItem("admin-theme");if(mode==="dark"||mode==="light")document.documentElement.dataset.theme=mode}catch{}</script>
    <link nonce="${nonce}" rel="stylesheet" href="${url(css)}">
    <script nonce="${nonce}" type="module" src="${url(js)}" ${chunks}></script></head>
    <body data-build="${signedIn ? safeBuild : ''}"${signedIn ? ` data-ui="${newUi?'new':'classic'}"${retire?' data-retire="yes"':''}` : ''}>${signedIn ? '<svg aria-hidden="true" width="0" height="0" hidden></svg><main></main>' : login}
    ${signedIn?`<script nonce="${nonce}" src="/admin/assets/log-writes.js"></script>`:''}
    <noscript>Enable JavaScript to use this page.</noscript></body></html>`;
  return new Response(html, { headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`
  } });
}
