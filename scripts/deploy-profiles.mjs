import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const warning = 'Profile import accepted; publication PENDING or unconfirmed. Permissions may not yet be in force. In Admin, compare the policy copies, review any blocked conflict and retry publication before relying on these changes.';

export async function deployProfiles(config, post, summary, log = console.log, pause = sleep) {
  if (!config?.connections || typeof config.connections !== 'object' || Array.isArray(config.connections)) throw Error('Invalid config');
  const result = await post({ action: 'import_profiles', config });
  if (result?.ok !== true || result.accepted !== true) throw Error('Import not confirmed');
  const { publication_id, imported } = result;
  const confirmed = r => r?.ok === true && r.published === true && r.publish_pending === false;
  log(JSON.stringify({ accepted: true, imported: Number.isSafeInteger(imported) ? imported : null,
    published: confirmed(result), publish_pending: typeof result.publish_pending === 'boolean' ? result.publish_pending : null }));
  if (confirmed(result)) return;
  if (typeof publication_id === 'string' && /^[a-f0-9]{64}$/.test(publication_id)) {
    for (let i = 0; i < 4; i++) {
      await pause(3000);
      try {
        const status = await post({ action: 'import_profiles_status', publication_id });
        if (confirmed(status) && status.publication_id === publication_id) {
          log(JSON.stringify({ accepted: true, published: true, publish_pending: false }));
          return;
        }
      } catch { /* Lost status replies never justify repeating the import. */ }
    }
  }
  log(`::warning::${warning}`);
  summary(`### ⚠️ ${warning}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { WORKER_URL, RUNNER_KEY, PROFILES_CONFIG, GITHUB_STEP_SUMMARY } = process.env;
  const post = async body => {
    const response = await fetch(`${WORKER_URL}/admin/control`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(body.action === 'import_profiles' ? 60000 : 8000),
      headers: { 'x-runner-key': RUNNER_KEY, 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
    if (!response.ok) throw Error('Control request failed');
    return response.json();
  };
  try {
    await deployProfiles(JSON.parse(PROFILES_CONFIG), post, text => appendFileSync(GITHUB_STEP_SUMMARY, text));
  } catch {
    console.error('::error::Profile import or reporting failed. Check PROFILES_CONFIG and compare the stored policy before retrying.');
    process.exitCode = 1;
  }
}
