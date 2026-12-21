import { request } from '../core/api.js';
import { action, element, link, segments, undoToast } from '../ui/components.js';
import { agentSheet } from './agent-edit.js';

const keysPath = '/admin/api/tokens';
const preferences = ['default', 'mine', 'this'];
const secretRows = data => (data.runner?.tokens || []).filter(row => row.source === 'secret');

export function keyBody(kind, fields, data) {
  const { name, prefer, use, scope, rules, groups, value } = fields;
  switch (kind) {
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

function keyInput(parent, title, initial = '', choices) {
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
  function review(title, detail, body, reverse) {
    const sheet = agentSheet('Review and save');
    const cancel = action('Cancel review', () => sheet.close());
    const save = action('Save change', async () => {
      if (!root.isConnected) return sheet.close();
      save.disabled = cancel.disabled = true;
      sheet.oncancel = event => event.preventDefault();
      try {
        const result = await request(keysPath, body);
        if (!result.ok) throw new Error();
        if (body.action === 'replace') {
          const { name, account, expires } = result.replaced;
          data.tokens = data.tokens.map(t => t.name === name ? { ...t, account, expires } : t);
        } else data = { ...result, runner: data.runner };
        renderKeys();
        notice.replaceChildren(reverse ? undoToast('Saved.', () => review('Undo ' + title, 'Restore the previous settings.', reverse)) : element('p', 'Saved.'));
      } catch (error) {
        notice.textContent = error.message === '409' ? 'Conflict. Check the existing name before saving.' : 'Save not confirmed. Refresh to check before trying again.';
      } finally {
        sheet.close();
      }
    });
    sheet.addEventListener('close', () => { delete body.token; }, { once: true });
    sheet.append(element('h3', title), element('p', detail, 'key-diff'), cancel, save);
    cancel.focus();
  }
  function tokens() {
    const add = card('New personal access token');
    const name = keyInput(add, 'Token name');
    const secret = keyInput(add, 'New token value');
    secret.type = 'password';
    secret.autocomplete = 'off';
    const show = action('Show token', () => {
      secret.type = secret.type === 'password' ? 'text' : 'password';
      show.textContent = secret.type === 'password' ? 'Show token' : 'Hide token';
    });
    add.append(show);
    const pref = keyInput(add, 'New preference', 'default', preferences);
    add.append(action('Add token', () => {
      const body = keyBody('add', { name: name.value, token: secret.value, prefer: pref.value });
      secret.value = '';
      secret.type = 'password';
      show.textContent = 'Show token';
      if (!body.name || !body.token || body.name === body.token || /^(gh[pousr]_|github_pat_)/i.test(body.name)) {
        notice.textContent = 'Enter a name and a separate token value.';
        return;
      }
      if (data.tokens.some(t => t.name === body.name.toLowerCase())) {
        notice.textContent = 'Name already in use. Choose Replace token on the existing personal token.';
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
      box.append(action('Replace token', () => {
        const sheet = agentSheet('Replace token');
        sheet.append(element('p', name + ' · ' + (token.account || 'Unknown account')), element('p', impact(token)));
        const value = keyInput(sheet, 'Replacement value');
        value.type = 'password';
        value.autocomplete = 'off';
        const proceed = action('Review and save', () => {
          const body = keyBody('replace', { name, token: value.value });
          value.value = '';
          sheet.close();
          review('Replace token: ' + name, impact(token) + '\nOnly a token from the same GitHub account is accepted. Name, class, scope and routing stay unchanged. This cannot be undone.', body);
        });
        proceed.disabled = true;
        value.oninput = () => { proceed.disabled = !value.value.trim(); };
        sheet.addEventListener('close', () => { value.value = ''; }, { once: true });
        sheet.append(action('Cancel replacement', () => sheet.close()), proceed);
        value.focus();
      }));
      const prefer = keyInput(box, 'Preference for ' + name, token.prefer, preferences);
      box.append(action('Save preference', () => review('Preference for ' + name, token.prefer + ' → ' + prefer.value, keyBody('prefer', { name, prefer: prefer.value }), keyBody('prefer', token))));
      const use = keyInput(box, 'Class for ' + name, token.use, ['full', 'read', 'off']);
      const limit = keyInput(box, 'Owner or repository scope for ' + name, scope);
      box.append(action('Save scope and class', () => review('Access for ' + name, token.use + ' / ' + (scope || 'all') + ' → ' + use.value + ' / ' + (limit.value || 'all') + '\nBefore: ' + impact(token) + '\nAfter: ' + impact({ name, use: use.value }), keyBody('class', { name, use: use.value, scope: limit.value }), keyBody('class', { name, use: token.use, scope }))), action('Remove token', () => review('Remove ' + name, 'These profiles may lose access. This cannot be undone. ' + impact(token), keyBody('remove', token))));
    }
  }
  function routing() {
    const box = card('Repository routing');
    for (const rule of data.repo_rules) {
      const kind = data.tokens.some(t => t.name === rule.token && t.kind === 'app') || rule.token === 'reserve' ? 'App ' : 'token ';
      box.append(element('p', 'For ' + rule.repo + (rule.only ? ', use only ' : ', prefer ') + kind + rule.token + '.'));
    }
    box.append(element('p', 'One rule per line: owner/repo = name. Use owner/* for every repository. Add only to prevent fallback. Choices: main, reserve, ' + keyBody('rules', {}, data).known.join(', ')));
    function editor(parent, title, kind, field, initial, options) {
      const input = keyInput(parent, title, initial, options);
      const wire = value => keyBody(kind, { [field]: value }, data);
      parent.append(action('Save ' + title, () => review(title, 'Before: ' + (initial || 'none') + '\nAfter: ' + (input.value || 'none'), wire(input.value), wire(initial))));
    }
    editor(box, 'rules', 'rules', 'rules', data.repo_rules_text || '', 'lines');
    editor(card('Default preference'), 'default', 'default', 'prefer', data.prefer_default, ['mine', 'this']);
    editor(card('Token groups'), 'groups', 'groups', 'groups', data.groups_text || '', 'lines');
    const internal = card('Internal actions');
    const old = internalChoices(data.internal_token);
    const controls = Object.entries(old).map(([area, value]) => [area, keyInput(internal, area, value, ['auto', 'user', 'reserve'])]);
    internal.append(action('Save internal routing', () => {
      const before = keyBody('internal', { value: old });
      const after = keyBody('internal', { value: Object.fromEntries(controls.map(([area, input]) => [area, input.value])) });
      review('Internal routing', before.value + '\n→ ' + after.value, after, before);
    }));
  }
  function renderKeys() {
    content.replaceChildren(element('h2', tab));
    if (tab === 'Tokens') tokens(); else routing();
  }
  async function load() {
    root.replaceChildren(element('p', 'Loading keys…', 'skeleton'));
    try {
      const [keys, state] = await Promise.all([request(keysPath), request('/admin/api/state')]);
      data = keys;
      rows = state.rows;
      if (!Array.isArray(rows)) throw new Error();
      root.replaceChildren(segments('Keys', ['Tokens', 'Routing'], choice => {
        if (tab === choice) return;
        tab = choice;
        renderKeys();
      }), notice, content, link('Classic tokens and Apps', '/admin/tokens'));
      renderKeys();
    } catch {
      root.replaceChildren(element('p', 'Could not load keys or profiles.'), action('Retry keys', load));
    }
  }
  load();
  return root;
}
