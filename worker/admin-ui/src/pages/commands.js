import { request } from '../core/api.js';
import { action, element, link } from '../ui/components.js';

const catalog = '/admin/api/fullapp';
export const countBody = full_app => ({ action:'count', full_app });
export const findBody = ({find,permission,kind,max_risk}) =>
  ({ action:'find', find, permission, kind, max_risk, limit:150 });

function field(box, name, title, options) {
  const label = element('label', title);
  const control = element(options ? 'select' : 'input');
  control.name = name;
  for (const [value,text] of options || []) {
    const option = element('option', text);
    option.value = value;
    control.append(option);
  }
  label.append(control);
  box.append(label);
  return control;
}

function finder(permissions) {
  const box = element('section','','card');
  box.append(element('h2','Find App commands'));
  const words = field(box,'find','Command name or path');
  const permission = field(box,'permission','Permission',[
    ['','Any permission'], ...permissions.map(p => [p.key,p.kind + ': ' + p.title])
  ]);
  const kind = field(box,'kind','Kind',[
    ['','All kinds'],['R','Repository'],['O','Organization'],['U','User'],['E','Enterprise'],['A','App']
  ]);
  const risk = field(box,'max_risk','Maximum risk',[1,2,3,4,5].map(n => [String(n),String(n)]));
  risk.value = '5';
  const status = element('p');
  status.setAttribute('role','status');
  const results = element('div');
  const find = action('Find', async () => {
    find.disabled = true;
    results.replaceChildren();
    status.textContent = 'Searching…';
    try {
      const body = findBody({find:words.value,permission:permission.value,kind:kind.value,max_risk:risk.value});
      const data = await request(catalog,body);
      status.textContent = `${data.total} found · ${data.shown} shown`;
      for (const row of data.commands) {
        const entry = element('article');
        entry.append(element('h3',row.command),element('code',row.method + ' ' + row.path),
          element('p',['Risk ' + row.risk, row.permissions.join(', '), row.needs].filter(Boolean).join(' · ')));
        results.append(entry);
      }
    } catch {
      status.textContent = 'Search failed. Select Find to retry.';
    } finally { find.disabled = false; }
  });
  words.onkeydown = event => { if (event.key === 'Enter') find.click(); };
  box.append(find,status,results);
  return box;
}

export function commandsPage() {
  const root = element('div','','keys');
  async function load() {
    root.replaceChildren(element('p','Loading command catalog…','skeleton'));
    try {
      const data = await request(catalog);
      if (!root.isConnected) return;
      const list = element('section','','card');
      list.append(element('h2','Connection levels'),element('p',data.cfg.on
        ? 'Server enabled · ' + data.cfg.app
        : 'Server disabled. Counts show configured access only.'));
      if (!data.connections.length) list.append(element('p','No connections.'));
      const counts = new Map();
      for (const row of data.connections) {
        const policy = row.full_app || 'off';
        const level = policy === 'off' ? 0 : policy.split(' ')[0];
        const count = element('p','Counting…');
        list.append(element('h3',row.label || row.id),
          element('p',`${row.id} · ${row.tier} · Level ${level} · ${policy}`), count);
        if (!counts.has(policy)) counts.set(policy,request(catalog,countBody(policy)));
        counts.get(policy).then(result => {
          count.textContent = `${result.allowed} of ${result.total} commands allowed`;
        }).catch(() => { count.textContent = 'Count unavailable. Refresh levels to retry.'; });
      }
      list.append(action('Refresh levels',load));
      root.replaceChildren(list,finder(data.permissions),link('Open classic Commands','/admin/commands'));
    } catch {
      root.replaceChildren(element('p','Catalog unavailable.'),action('Retry catalog',load));
    }
  }
  load();
  return root;
}
