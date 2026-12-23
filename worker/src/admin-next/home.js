import { loadProfiles, keyId, profileFor } from '../profiles.js';
import { loadExtra, publicView, loadRunnerStatus } from '../extra-tokens.js';
import { FULL_APP_CFG_KEY, normFullAppCfg } from '../full-app.js';
import { adminAlerts } from '../admin-status.js';
import { homeQuota } from '../cf-quota.js';
import { signingStatus } from '../signing-key.js';

const checks = new Map();
export function rememberChecks(env, runs) {
  if (!env.GH_REPO) return;
  if (checks.size >= 8) checks.delete(checks.keys().next().value);
  checks.set(env.GH_REPO, { at: Date.now(), results: runs.map(r => r?.conclusion || r?.status || 'unknown') });
}

export function scope(env) {
  return { commands: env.admin_stop_commands === 'on', code: env.admin_stop_code === 'on' };
}

export function minutes(env) {
  const n = Number(env.admin_session_minutes);
  return Number.isInteger(n) && n >= 5 && n <= 480 ? n : 60;
}

// No seeding, scheduled runs, live probes, saverOn or access to the snapshot repo.
export async function home(env, s, clientKeys, clean) {
  const [data, keys, runner, waking, extra, tokenStatus, cfg, cloudflare] = await Promise.all([
    loadProfiles(env), Promise.all(clientKeys(env).map(k => keyId(k))),
    env.STATE.get('runner', 'json'), env.STATE.get('waking', 'json'),
    loadExtra(env).then(publicView), loadRunnerStatus(env),
    env.STATE.get(FULL_APP_CFG_KEY, 'json'), homeQuota(env)
  ]);
  const rows = [...new Set([...keys, ...Object.keys(data.connections)])].map(id =>
    ({id, present:keys.includes(id), profile:profileFor(data,id,env)}));
  const health = {runner:runner ? 'up' : waking ? 'starting' : 'sleeping',
    configured:{profiles:env.PROFILES !== 'off', admin_password:!!env.ADMIN_MASTER_PASSWORD}};
  const paused = data.paused || null;
  const alerts = [];
  const signing=signingStatus(env);
  if(signing.error)alerts.push({level:'error',text:signing.error,action:'Signing status',target:'/admin'});
  function add(items, action, target) {
    for (const {level,text} of items) alerts.push({level,text:clean(text),action,target});
  }
  add(cloudflare?.alerts || [], 'Quota settings', '/admin/server#cf-settings');
  add(adminAlerts({extra,tokenStatus}), 'Review access', '/admin/tokens');
  add(adminAlerts({rows}), 'Review agents', '/admin/connections');
  add(adminAlerts({health,admin:{...s,paused}}), 'Open overview', '/admin');
  const tiles = [
    ['Runner',health.runner,'/admin'],
    ['Agents',`${rows.filter(r => r.profile.enabled).length} of ${rows.length} on`,'/admin/connections'],
    ['GitHub access',`${extra.tokens.length} extra credentials`,'/admin/tokens'],
    ['App commands',normFullAppCfg(cfg).on ? 'On' : 'Off','/admin/commands']
  ].map(([label,value,target]) => ({label,value,target}));
  const n = alerts.length;
  return {
    state: paused ? 'Stopped' : !n ? 'All good' : n === 1 ? '1 thing needs you' : `${n} things need you`,
    tiles, alerts, cloudflare, checks:checks.get(env.GH_REPO) || null,
    recent:(s.log || []).slice(0,10).map(e => ({at:e.at,what:clean(e.what)})),
    scope:scope(env), paused:paused && {at:paused.at, ids:paused.ids.filter(id => Object.hasOwn(data.connections,id))}
  };
}
