# Costs and limits

For the [hosted setup](SETUP.md), check both GitHub Actions and Cloudflare. Local stdio and self-hosted HTTP do not require these hosted services.

## GitHub Actions

Standard GitHub-hosted runners on public repositories do not consume private-repository minute allowances. Private repositories use the account’s included minutes and can incur charges. Check your account's billing and usage before enabling schedules. Include tests, deployments and overlapping handovers, not only tool calls.

A hosted runner sleeps after 15 idle minutes by default. It serves for at most 345 minutes; the job timeout is 355 minutes. The [workflow reference](WORKFLOWS.md) lists other job limits and schedules. A timeout is not an estimate of actual billable minutes.

## Cloudflare Free

Account-wide, **00:00 UTC** reset. Admin → Usage → **Cloudflare daily quota** shows used / limit, percentage and projected end of day (ceiling of usage × 86,400 / elapsed UTC seconds at sample time). These are adaptive analytics estimates, not a billing ledger. The existing Status alerts show 50% and 80% levels by default (table below) based on measured use, not projection. The sampler logs threshold crossings. No new alert transport.

| Resource | Free per UTC day | 50% | 80% |
|---|---:|---:|---:|
| Worker requests | 100,000 | 50,000 | 80,000 |
| KV reads | 100,000 | 50,000 | 80,000 |
| KV writes, deletes and lists, each separately | 1,000 | 500 | 800 |
| Durable Object requests | 100,000 | 50,000 | 80,000 |
| Durable Object SQLite rows read | 5,000,000 | 2,500,000 | 4,000,000 |
| Durable Object SQLite rows written | 100,000 | 50,000 | 80,000 |

For setup see [Enable measurement](HOSTING.md#enable-measurement). If operations fail, use the [Cloudflare quota runbook](runbooks/platform.md#cloudflare-quota-reached).

## GitHub API

GitHub API limits are separate from Cloudflare quotas. PATs for the same account share a quota. Check `server_info` with `{"view":["rate"]}` for observed balances and reset times available to your connection. An unknown balance is not zero.
