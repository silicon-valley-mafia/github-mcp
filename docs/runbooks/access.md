# Access incidents

## Admin lockout

- **Symptoms:** Login says too many attempts, `/admin` returns 404, or the passcode is missing.
- **Check:** Check auto-off and the latest ON run; read the new passcode only from the private config repository. Five failed logins at one address and 50 overall in a 15-minute window are different limits.
- **Fix:** Respect the retry time. During a global lock, use a recently trusted unlocked address if available, or wait. If the page is off or the passcode was lost, run **admin: turn admin page ON**; it ends prior sessions. Replace a lost master password in deployment secrets and redeploy. Do not relax login mode just to bypass a lock.
- **Verify:** Sign in, check expiry and Events, and ensure restrictions remain in place. During active misuse use [no-admin containment](../INCIDENT.md#minute-12-contain) rather than repeatedly trying passwords.

## Tracing agent misuse

- **Symptoms:** Unexpected repository changes, excessive calls, or repeated permission refusals.
- **Check:** Correlate UTC time, tool, repository and request/connection IDs where recorded in audit, agent **Activity**, Events and the GitHub audit/history. These views do not necessarily capture every in-flight write or every argument. Use **Test a call** with the relevant tool/target to inspect policy without repeating the real action.
- **Fix:** Disable the implicated connection, or Stop if attribution is uncertain. Rotate exposed credentials and narrow repositories, tools and branches before restoring access.
- **Verify:** Confirm a harmless request under that connection is refused, check the actual destination for outstanding writes, and record evidence without credentials.
