import { keyId, loadProfiles, normalizeProfile, profileFor } from '../src/profiles.js';
import { pageBuild } from '../src/connection-draft.js';

// Model opening the editor without triggering an extra seed transaction. An
// explicit base is always the caller's snapshot, including stale test cases.
export async function connectionRequest(env, body) {
  const request = { page_build: pageBuild(env), ...body };
  if (Object.hasOwn(body, 'base') || body.restore || body.dismiss_restore) return request;
  const data = await loadProfiles(env);
  request.base = profileFor(data, body.id, env);
  if (!data.seeded && !data.connections[body.id]) {
    for (const key of String(env.MCP_KEY || '').split(/[\s,]+/)) {
      if (key.length >= 16 && await keyId(key) === body.id) {
        request.base = normalizeProfile({ tier: 'full', label: 'existing key (seeded)' });
        break;
      }
    }
  }
  return request;
}
