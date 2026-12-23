# Storage incidents

## Rebuild after KV loss

- **Symptoms:** Deployment starts empty, admin settings disappear, or a namespace no longer exists.
- **Check:** Confirm the bound namespace in Cloudflare and locate a trusted commit or named save in the private config repo. Save evidence and [block client traffic without relying on a stored Stop](../INCIDENT.md#minute-12-contain) before restoring. Replace exposed static keys and revoke affected issuer credentials if KV writes are unavailable; defaults are not a replacement for the old permissions.
- **Fix:** Redeploy with a valid state binding. Restore `profiles/profiles.json` using the verified `PROFILES_CONFIG` import or the authenticated backup workflow, according to [Config import](../ADMIN.md#config-import-and-emergency-stop). Restore `settings.json`, `tokens.json` and `connect.json` through [Backups and restore](../ADMIN.md#backups-and-restore). Snapshots do not contain credentials: re-provision secrets and token entries separately, check approvals, and expect OAuth clients to need authorization again if their grant state was lost.
- **Verify:** Check the import result, profiles, defaults, Stop state, allowed and refused test calls, runner registration, and audit writes before letting traffic back.

## Log repository full

- **Symptoms:** Storage alert, writer check failure, or audit/usage publication stalls.
- **Check:** Inspect **Repos**, Actions, target health and recent writer errors. Distinguish capacity from permission, privacy, rate, or branch problems.
- **Fix:** Use the [supported rollover procedure](../TROUBLESHOOTING.md#storage-rollover-failed). Do not edit pointers by hand or delete the previous repository. “Committed, handover pending” means publication succeeded; finish handover. Use **Resolve pending change** before **Clear plan**.
- **Verify:** Confirm the active target, writer check, a new audit entry and readable history in the previous private repository.
