import { pathToFileURL } from 'node:url';

// Only the exit code crosses the step boundary. Never log the account, headers,
// GraphQL errors, exception messages or response body.
export async function canReadAnalytics(env, send = fetch, now = new Date()) {
  const { CF_ANALYTICS_TOKEN: token, CF_ANALYTICS_ACCOUNT: id } = env;
  if (!token?.trim() || !id?.trim()) return false;
  const query = `query AnalyticsRead($id: string!, $today: Date!) {
    viewer { accounts(filter: {accountTag: $id}) {
      workersInvocationsAdaptive(limit: 1, filter: {date_geq: $today}) { sum { requests } }
    } }
  }`;
  try {
    const response = await send('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({query, variables: {id, today: now.toISOString().slice(0, 10)}})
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
