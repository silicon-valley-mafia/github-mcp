# Operator runbooks

For active misuse or an outage in progress, start with [the first 5 minutes](../INCIDENT.md). These runbooks assume the hosted Worker and Actions runner unless stated otherwise.

| Runbook | Use when |
|---|---|
| [Cloudflare quota reached](platform.md#cloudflare-quota-reached) | Worker requests or storage operations are refused |
| [Secret leaked or rotated](credentials.md#secret-leaked-or-rotated) | A credential is exposed or must change |
| [Token expired](credentials.md#token-expired) | A GitHub identity fails or the expiry check alerts |
| [Runner stuck](runner.md#runner-stuck) | Wake does not complete, a registered run is silent, or there are overlapping runs |
| [Handover refused](runner.md#handover-refused) | The other slot fails to start or handover is rejected |
| [Rebuild after KV loss](storage.md#rebuild-after-kv-loss) | The namespace is gone or the Worker starts empty |
| [Log repository full](storage.md#log-repository-full) | Audit, logs, backups or usage cannot publish |
| [Admin lockout](access.md#admin-lockout) | Login is blocked or the passcode is missing |
| [Actions outage](platform.md#actions-outage) | No new runner can start |
| [Tracing agent misuse](access.md#tracing-agent-misuse) | A tool executed unexpectedly or keeps being refused |
