import { request } from '../core/api.js';
import { drafts } from '../core/store.js';
import { action, element, link, segments, undoToast } from '../ui/components.js';
import { agentSheet } from '../ui/components.js';
import {appInventory} from '../ui/app-inventory.js';

const keysPath = '/admin/api/tokens';
const connectPath = '/admin/api/connect';
const preferences = ['default', 'mine', 'this'];
const secretRows = data => (data.runner?.tokens || []).filter(row => row.source === 'secret');

export function keyBody(kind, fields, data) {
  const { name, prefer, use, scope, rules, groups, value } = fields;
  switch (kind) {
    case 'add_app': return {action:kind,name:name.trim(),app_id:fields.app_id.trim(),private_key:fields.private_key,prefer,use};
    case 'approve': case 'revoke': return {action:kind,id:String(fields.id)};
    case 'approve_install': case 'revoke_install': return {action:kind,name,id:String(fields.id)};
    case 'device_start': case 'device_poll': return {action:kind,name};
    case 'user_signin': return {action:kind,name,on:fields.on};
    case 'app_secret': return {action:kind,name,client_secret:fields.client_secret};
    case 'user_remove': return {action:kind,name,login:fields.login};
    case 'add': return { action: kind, name: name.trim(), token: fields.token.trim(), prefer };
    case 'replace': return { action: kind, name, token: fields.token.trim() };
    case 'remove': return { action: kind, name };
    case 'class': return { action: kind, name, use, scope };
    case 'prefer': return { action: kind, name, prefer };
    case 'default': return { action: kind, prefer };
    case 'groups': return { action: kind, groups };
    case 'rules': return { action: kind, rules, known: [...data.tokens, ...secretRows(data)].map(row => row.name) };
    case 'internal': return { action: kind, value: Object.keys(internalChoices('')).map(area => area + '=' + value[area]).join(',') };
    default: throw new Error('Unsupported key change');
  }
}

export function internalChoices(raw) {
  const areas = { audit: 'auto', labels: 'auto', guards: 'auto', polling: 'reserve', logs: 'reserve' };
  for (const pair of (raw || '').split(',')) {
    if (!pair.trim()) continue;
    const [area, value] = pair.includes('=') ? pair.trim().split('=') : ['*', pair.trim()];
    if (area === '*') for (const key of Object.keys(areas)) areas[key] = value;
    else if (Object.hasOwn(areas, area)) areas[area] = value;
  }
  return areas;
}

// Profile eligibility, not evidence that the credential was actually used.
export function keyAgents(token, rows, groups) {
  return rows.filter(({ profile }) => {
    const grant = Array.isArray(profile.token_access) ? profile.token_access : profile.extra_tokens;
    if (Array.isArray(grant)) return grant.some(item => item === token.name || groups?.[item.replace(/^@/, '')]?.includes?.(token.name));
    return token.use !== 'off' && (grant === 'all' || (grant !== 'none' && profile.tier !== 'read-only'));
  }).map(row => row.profile.label ? row.profile.label + ' (' + row.id + ')' : row.id);
}

function fieldFor(parent, title, initial = '', choices) {
  const label = element('label', title);
  const input = element(Array.isArray(choices) ? 'select' : choices === 'lines' ? 'textarea' : 'input');
  if (Array.isArray(choices)) for (const item of choices) input.append(element('option', item));
  if (choices === 'lines') input.rows = 5;
  input.name = title;
  input.value = initial;
  label.append(input);
  parent.append(label);
  return input;
}

function masked(parent, title) {
  const input = fieldFor(parent, title);
  input.type = 'password';
  input.autocomplete = 'off';
  const toggle = action('Show ' + title, () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    toggle.textContent = (show ? 'Hide ' : 'Show ') + title;
  });
  parent.append(toggle);
  return input;
}

export function installations(app, runner) {
  const seen = runner?.tokens?.find(t => t.name === app.name && t.source === 'admin')?.installations || [];
  const approved = app.approved || [];
  return seen.map(x => ({ ...x, state: approved.some(a => a.id === x.id && a.account === x.account)
    ? x.suspended ? 'approved (suspended)' : 'approved' : 'pending' }))
    .concat(approved.filter(a => !seen.some(x => x.id === a.id)).map(a => ({...a, state:'approved, no longer installed'})));
}

export function keysPage() {
  const root = element('div', '', 'keys');
  const content = element('div');
  const notice = element('div');
  notice.setAttribute('role', 'status');
  let data, rows, tab = 'Tokens';
  const impact = token => 'Eligible profiles: ' + (keyAgents(token, rows, data.groups).join(', ') || 'none');
  const card = title => {
    const box = element('section', '', 'card');
    box.append(element('h3', title));
    content.append(box);
    return box;
  };
  function review(title, detail, body, reverse, path = keysPath) {
    const sheet = agentSheet('Review and save');
    drafts.set(sheet,{title,detail});
    const cancel = action('Cancel review', () => sheet.close());
    const save = action('Save change', async () => {
      if (!root.isConnected) return sheet.close();
      save.disabled = cancel.disabled = true;
      sheet.oncancel = event => event.preventDefault();
      try {
        const result = await request(path, body, async (url, options) => {
          const response = await fetch(url, options);
          if (!response.ok && (body.action === 'replace' && [400,404].includes(response.status) ||
              body.action === 'class' && response.status === 409)) {
            throw Object.assign(new Error(String(response.status)), {reason:await response.json()});
          }
          return response;
        });
        if (!result.ok) throw new Error();
        if (body.action === 'replace') {
          const { name, account, expires } = result.replaced;
          data.tokens = data.tokens.map(t => t.name === name ? { ...t, account, expires } : t);
        } else if (path === keysPath) data = { ...result, runner: data.runner };
        draw();
        notice.replaceChildren(reverse ? undoToast('Saved.', () => review('Undo ' + title, 'Restore prior settings.', reverse)) : element('p', 'Saved.'));
        if (result.warning) notice.append(element('p', result.warning, 'banner'));
      } catch (error) {
        if (body.action === 'replace' && error.reason) {
          notice.textContent = 'Refused, nothing changed. ' + String(error.reason.error || '').replaceAll(body.token, '[hidden]');
        } else if (error.reason?.confirm && !body.confirm) {
          sheet.insertBefore(element('p', error.reason.error, 'banner'), cancel);
          save.textContent = 'Confirm access';
          body.confirm = true;
          save.disabled = cancel.disabled = false;
          sheet.oncancel = null;
          cancel.focus();
        } else notice.textContent = error.message === '409' ? 'Name conflict.' : 'Save unconfirmed. Refresh before retrying.';
      } finally {
        if (save.disabled) sheet.close();
      }
    });
    sheet.addEventListener('close', () => { drafts.delete(sheet); delete body.token; delete body.private_key; delete body.client_secret; }, { once: true });
    const preview = drafts.get(sheet);
    sheet.append(element('h3', preview.title), element('p', preview.detail, 'key-diff'), cancel, save);
    cancel.focus();
  }
  function tokens() {
    const add = card('New personal access token');
    const name = fieldFor(add, 'Token name');
    const secret = fieldFor(add, 'New token value');
    secret.type = 'password';
    secret.autocomplete = 'off';
    const show = action('Show token', () => {
      secret.type = secret.type === 'password' ? 'text' : 'password';
      show.textContent = secret.type === 'password' ? 'Show token' : 'Hide token';
    });
    add.append(show);
    const pref = fieldFor(add, 'New preference', 'default', preferences);
    add.append(action('Add token', () => {
      const body = keyBody('add', { name: name.value, token: secret.value, prefer: pref.value });
      secret.value = '';
      secret.type = 'password';
      show.textContent = 'Show token';
      if (!body.name || !body.token || body.name === body.token || /^(gh[pousr]_|github_pat_)/i.test(body.name)) {
        notice.textContent = 'Check name and token.';
        return;
      }
      if (data.tokens.some(t => t.name === body.name.toLowerCase())) {
        notice.textContent = 'Name taken. Use Replace token for a PAT.';
        return;
      }
      review('Add ' + body.name, 'Full class, unrestricted scope. Preference: ' + body.prefer + '. ' + impact({ name: body.name.toLowerCase(), use: 'full' }), body);
    }));
    for (const token of [...data.tokens.filter(t => t.kind !== 'app'), ...secretRows(data)]) {
      const box = card(token.name);
      const fixed = token.source === 'secret';
      const scope = (token.scope || []).join(' ');
      box.append(element('p', (fixed ? 'Runner secret' : 'Personal access token') + ' · ' + (token.account || 'Unknown account') + ' · Scope: ' + (scope || (fixed ? 'Managed externally' : 'all'))), element('p', impact(token)), element('p', 'Last used: ' + (token.last_used || token.last_used_at || 'not recorded') + ' · Expires: ' + (token.expires || token.token_expires_at || 'unknown')));
      if (fixed) continue;
      const name = token.name;
      if (!token.account) box.append(element('p','Cannot replace: no stored account to verify ownership against.'));
      else box.append(action('Replace token', () => {
        const sheet = agentSheet('Replace token');
        sheet.append(element('p', name + ' · ' + (token.account || 'Unknown account')), element('p', impact(token)));
        const value = masked(sheet, 'Replacement value');
        const proceed = action('Review and save', () => {
          const body = keyBody('replace', { name, token: value.value });
          value.value = '';
          sheet.close();
          review('Replace token: ' + name, impact(token) + '\nSame account only. Name, class, scope and routing stay. No undo.', body);
        });
        proceed.disabled = true;
        value.oninput = () => { proceed.disabled = !value.value.trim(); };
        sheet.addEventListener('close', () => { value.value = ''; }, { once: true });
        sheet.append(action('Cancel replacement', () => sheet.close()), proceed);
        value.focus();
      }));
      policy(box, token);
    }
  }
  function policy(box, token) {
      const { name } = token;
      const scope = (token.scope || []).join(' ');
      const prefer = fieldFor(box, 'Preference for ' + name, token.prefer, preferences);
      box.append(action('Save preference', () => review('Preference for ' + name, token.prefer + ' → ' + prefer.value, keyBody('prefer', { name, prefer: prefer.value }), keyBody('prefer', token))));
      const use = fieldFor(box, 'Class for ' + name, token.use, ['full', 'read', 'off']);
      const limit = fieldFor(box, 'Owner or repository scope for ' + name, scope);
      box.append(action('Save scope and class', () => review('Access for ' + name, token.use + ' / ' + (scope || 'all') + ' → ' + use.value + ' / ' + (limit.value || 'all') + '\nBefore: ' + impact(token) + '\nAfter: ' + impact({ name, use: use.value }), keyBody('class', { name, use: use.value, scope: limit.value }), keyBody('class', { name, use: token.use, scope }))), action('Remove token', () => review('Remove ' + name, 'Access may be lost. No undo. ' + impact(token), keyBody('remove', token))));
  }
  function approvals(box, list, name) {
    if (!list.length) box.append(element('p','No installations reported.'));
    for (const row of list) {
      const approve = row.state === 'pending';
      const kind = approve ? 'approve' : 'revoke';
      const title = (approve ? 'Approve ' : 'Revoke ') + row.account + ' #' + row.id;
      const permissions = Object.entries(row.permissions || {}).map(([key,v]) => key + ': ' + v).join(', ');
      box.append(element('p', [row.account, row.type, row.state, row.repository_selection,
        row.repos == null ? '' : row.repos + ' repos', permissions || 'Permissions not reported'].filter(Boolean).join(' · ')),
        action(title, () => review(title, (name || 'Connect') + (approve ? ': allow all granted permissions on the selected repositories.' : ': stop using this installation within about a minute.'),
          keyBody(name ? kind + '_install' : kind, {name,id:row.id}), null, name ? keysPath : connectPath)));
    }
  }
  function pair(name) {
    const sheet = agentSheet('Device sign-in · ' + name);
    const message = element('p','Asking GitHub…');
    let timer, expiry, ended = false;
    const stop = () => {
      ended = true;
      clearTimeout(timer);
      clearTimeout(expiry);
      message.replaceChildren();
    };
    sheet.addEventListener('close', stop);
    sheet.append(message, action('Cancel sign-in', () => sheet.close()));
    const active = () => !ended && sheet.open && root.isConnected;
    const fail = () => {
      stop();
      message.textContent = 'Sign-in ended. Close and try again.';
    };
    async function step(start, interval) {
      if (!active()) return sheet.close();
      try {
        const result = await request(keysPath, keyBody(start ? 'device_start' : 'device_poll', {name}));
        if (!active()) return;
        if (start) {
          if (result.verification_uri !== 'https://github.com/login/device' || !result.user_code) return fail();
          const visit = link('Open GitHub', result.verification_uri);
          visit.target = '_blank';
          visit.rel = 'noopener noreferrer';
          message.replaceChildren(visit, ' as the intended user and enter ', element('code',result.user_code), '. Expires in ' + Math.round(result.expires_in/60) + ' minutes.');
          expiry = setTimeout(fail, result.expires_in * 1000);
        } else if (!result.pending) {
          if (!result.ok) return fail();
          sheet.close();
          data = {...result, runner:data.runner};
          notice.textContent = result.login + ' signed in';
          draw();
          return;
        }
        const delay = Math.max(5, Number(result.interval) || interval || 5);
        timer = setTimeout(() => step(false, delay), delay * 1000);
      } catch { fail(); }
    }
    step(true);
  }
  function apps() {
    const inventory=element('div');
    content.append(inventory);
    request('/admin/api/rates').then(({rate})=>inventory.replaceChildren(appInventory(rate)))
      .catch(()=>inventory.replaceChildren(appInventory(null)));
    const add = card('Add an existing App');
    const nameField = fieldFor(add,'App name');
    const id = fieldFor(add,'App ID');
    const key = masked(add,'PEM key');
    const file = fieldFor(add,'PEM file');
    file.type = 'file';
    file.accept = '.pem';
    const pref = fieldFor(add,'App preference','default',preferences);
    const use = fieldFor(add,'App class','off',['off','read','full']);
    add.append(action('Add App', async () => {
      const pem = file.files[0];
      if (pem?.size > 10000) { notice.textContent = 'PEM file too large.'; return; }
      const name = nameField.value.trim();
      const app_id = id.value.trim();
      if (!/^[\w-]{1,32}$/.test(name) || !/^\d+$/.test(app_id)) { notice.textContent = 'Check App name and ID.'; return; }
      const body = keyBody('add_app',{name,app_id,prefer:pref.value,use:use.value,private_key:key.value});
      key.value = file.value = '';
      if (pem) {
        try { body.private_key = await pem.text(); }
        catch { notice.textContent = 'Cannot read PEM.'; return; }
      }
      if (add.isConnected) review('Add ' + name, 'App ' + app_id + ' · ' + body.use + ' · ' + body.prefer, body);
    }), link('Create a new App via classic','/admin/apps'), action('Refresh installations',async () => {
      try {
        const fresh = await request(keysPath);
        if (add.isConnected) { data = fresh; draw(); }
      } catch { notice.textContent = 'Refresh failed.'; }
    }));
    for (const app of data.tokens.filter(t => t.kind === 'app')) {
      const { name, user_signin:on } = app;
      const box = card(name + ' · App ' + app.app_id);
      box.append(element('p', [app.account,app.app_owner,impact(app)].filter(Boolean).join(' · ')));
      const slug = app.account?.split('[bot]')[0];
      if (slug && slug !== '?') {
        const owner = app.app_owner && app.app_owner !== slug ? 'organizations/' + encodeURIComponent(app.app_owner) + '/' : '';
        box.append(link('Install','https://github.com/apps/' + encodeURIComponent(slug) + '/installations/new'), ' ',
          link('Settings','https://github.com/' + owner + 'settings/apps/' + encodeURIComponent(slug)));
      }
      policy(box,app);
      box.append(element('h4','Installations'));
      approvals(box,installations(app,data.runner),name);
      box.append(element('h4','Device sign-in'),action(on ? 'Disable sign-in' : 'Enable sign-in', () =>
        review(name, on ? 'Stop user sign-in.' : 'App commands may act as signed-in users.', keyBody('user_signin',{name,on:!on}))));
      if (on) box.append(action('Sign in a user', () => pair(name)));
      for (const user of app.users || []) {
        box.append(element('p',[user.login,user.at,'Expires: ' + (user.expires || 'never'),user.refresh_failed ? 'Refresh failed; sign in again before expiry.' : user.refreshable ? 'renews' : ''].filter(Boolean).join(' · ')),
          action('Remove ' + user.login, () => review(name,'Stop acting as ' + user.login + ' until next sign-in.',keyBody('user_remove',{name,login:user.login}))));
      }
      box.append(element('p',app.client_secret ? 'Client secret set. Leave blank to remove.' : 'Without a client secret, expiring sign-ins end after 8 hours.'));
      const secret = masked(box,'Client secret');
      box.append(action('Save client secret', () => {
        const client_secret = secret.value;
        secret.value = '';
        review(name,client_secret.trim() ? 'Set client secret for renewal.' : 'Remove client secret.',keyBody('app_secret',{name,client_secret}));
      }));
    }
    const other = card('Other accounts via the Connect App');
    request(connectPath).then(d => approvals(other,[...d.installations,...d.gone])).catch(() => other.append(element('p','Refresh to retry.')));
  }
  function routing() {
    const box = card('Repository routing');
    for (const rule of data.repo_rules) {
      const target = rule.token==='reserve'?'reserve pool':(data.tokens.some(t => t.name === rule.token && t.kind === 'app') || rule.token.startsWith('app:') ? 'App ' : 'token ') + rule.token;
      box.append(element('p', 'For ' + rule.repo + (rule.only ? ', use only ' : ', prefer ') + target + '.'));
    }
    box.append(element('p', 'One per line: owner/repo = name. Use owner/* for all repos or append only to block fallback. Options: main, reserve, ' + keyBody('rules', {}, data).known.join(', ')));
    function editor(parent, title, kind, field, initial, options) {
      const input = fieldFor(parent, title, initial, options);
      const wire = value => keyBody(kind, { [field]: value }, data);
      parent.append(action('Save ' + title, () => review(title, 'Before: ' + (initial || 'none') + '\nAfter: ' + (input.value || 'none'), wire(input.value), wire(initial))));
    }
    editor(box, 'rules', 'rules', 'rules', data.repo_rules_text || '', 'lines');
    editor(card('Default preference'), 'default', 'default', 'prefer', data.prefer_default, ['mine', 'this']);
    editor(card('Token groups'), 'groups', 'groups', 'groups', data.groups_text || '', 'lines');
    const internal = card('Internal actions');
    const old = internalChoices(data.internal_token);
    const controls = Object.entries(old).map(([area, value]) => [area, fieldFor(internal, area, value, ['auto', 'user', 'reserve'])]);
    internal.append(action('Save internal routing', () => {
      const before = keyBody('internal', { value: old });
      const after = keyBody('internal', { value: Object.fromEntries(controls.map(([area, input]) => [area, input.value])) });
      review('Internal routing', before.value + '\n→ ' + after.value, after, before);
    }));
  }
  function draw() {
    content.replaceChildren(element('h2', tab));
    if (tab === 'Tokens') tokens(); else if (tab === 'Apps') apps(); else routing();
  }
  async function load() {
    const tabs = location.pathname.split('/')[4] === 'apps' ? ['Apps','Tokens','Routing'] : ['Tokens','Apps','Routing'];
    tab = tabs[0];
    root.replaceChildren(element('p', 'Loading keys…', 'skeleton'));
    try {
      const [keys, state] = await Promise.all([request(keysPath), request('/admin/api/state')]);
      data = keys;
      rows = state.rows;
      if (!Array.isArray(rows)) throw new Error();
      root.replaceChildren(segments('Keys', tabs, choice => {
        if (tab === choice) return;
        tab = choice;
        draw();
      }), notice, content, link('Classic tokens and Apps', '/admin/tokens'));
      draw();
    } catch {
      root.replaceChildren(element('p', 'Could not load keys or profiles.'), action('Retry keys', load));
    }
  }
  load();
  return root;
}
