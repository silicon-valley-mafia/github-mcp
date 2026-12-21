import { pathToFileURL } from 'node:url';

// Only the exit code crosses the step boundary. Never log the account, headers,
// GraphQL errors, exception messages or response body.
export async function canReadAnalytics(env, send = fetch, now = new Date()) {
  const { CF_ANALYTICS_TOKEN: token, CF_ANALYTICS_ACCOUNT: id } = env;
  if (!token?.trim() || !id?.trim()) return false;
  const query = `query AnalyticsRead($id: string!, $from: Time!, $to: Time!) {
    viewer { accounts(filter: {accountTag: $id}) {
      workersInvocationsAdaptive(limit: 1, filter: {datetime_geq: $from, datetime_lt: $to}) { sum { requests } }
    } }
  }`;
  try {
    // Match the sampler's half-open UTC window. At midnight use the last
    // completed second rather than sending an empty time range.
    const end = Math.floor(now.getTime() / 1000) * 1000;
    const start = Math.min(Math.floor(end / 86400000) * 86400000, end - 1000);
    const stamp = ms => new Date(ms).toISOString().replace('.000Z', 'Z');
    const response = await send('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({query, variables: {id, from: stamp(start), to: stamp(end)}})
    });
    if (!response.ok) return false;
    const { data, errors } = await response.json();
    if (errors != null && (!Array.isArray(errors) || errors.length)) return false;
    const accounts = data?.viewer?.accounts;
    if (!Array.isArray(accounts) || accounts.length !== 1) return false;
    const rows = accounts[0]?.workersInvocationsAdaptive;
    // Empty is valid just after midnight. Missing/null is not evidence of access.
    return Array.isArray(rows) && rows.every(row => Number.isFinite(row?.sum?.requests) && row.sum.requests >= 0);
  } catch { return false; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await canReadAnalytics(process.env) ? 0 : 1;
}
