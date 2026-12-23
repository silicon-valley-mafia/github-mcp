# Credential incidents

## Secret leaked or rotated

- **Symptoms:** Exposure in a log, chat, commit or connector, unexpected use, or mismatched credentials after a rotation.
- **Check:** Identify the issuer, affected deployment and all consumers. Record names and times only, never values.
- **Fix:** For exposure, revoke at the issuer first and then replace; for a planned rotation coordinate all consumers and retire the old credential promptly.

  | Credential | Replace and apply |
  |---|---|
  | `MCP_KEY` | Remove the exposed entry from the deployed Worker and GitHub secret; distribute a fresh, separate key and review its profile. This is separate from OAuth revocation. |
  | `RUNNER_KEY` | Update deployment secret, redeploy Worker, and start a matching runner. An old runner may not unregister with the new key; inspect registration and Actions. |
  | `MCP_GH_PAT` | Revoke at GitHub, replace in deployment configuration and redeploy Worker; start a fresh runner. Wake and admin workflow dispatch may be unavailable in between. |
  | `ADMIN_MASTER_PASSWORD` | Change the deployment secret and redeploy; use **Log out everywhere** if available or cycle the admin ON workflow to invalidate sessions. |
  | `CLOUDFLARE_API_TOKEN` | Revoke in Cloudflare and update the Actions secret. Verify with the next authorized settings/deploy run; rotating the deployment credential does not itself stop Worker traffic. |
  | `GH_APP_PRIVATE_KEY` | Rotate at GitHub, update the relevant App configuration and refresh the runner. Check outstanding installation credentials separately. |
  | `EXTRA_GH_PATS` or an admin-managed PAT | Revoke the affected token at GitHub. Update the secret and restart the runner, or use **Replace token** on the Keys page for an admin-managed token. Preserve the routing name. |
  | `TIMED_FINGERPRINT_KEY` | Follow [Policy store](../ADMIN.md#policy-store): a key change can invalidate existing shadow receipt or grant proofs. It is not a live client credential. |
  | `MCP_SIGNING_KEY` | Replace the independent Worker secret and redeploy. Check `SIGNING_KEY_MODE` and [signing-key guidance](../AUTH.md#optional-worker-only-signing-key). In separate mode plan for OAuth reconnection and fresh signed links; do not rotate `RUNNER_KEY` as a substitute. |
  | `CONFIG_TOKEN` | Replace the private configuration repository credential in Actions. Check the next authorized snapshot and passcode publication. |
  | `AUDIT_LOG_TOKEN` | Replace the audit repository credential in Actions and start a fresh runner. Confirm a new audit entry and check any passcode fallback using this credential. |
  | `E2E_TUNNEL_KEY` | Suspend affected test runs, replace this dedicated secret, redeploy the Worker and replace the runner. Verify authenticated read-only test routing, not just Worker fallback. |
  | `GH_CONNECT_APP_PRIVATE_KEY` | Revoke the exposed Connect App key in GitHub App settings, update its PEM secret and start a fresh runner. Review installation approvals and outstanding tokens separately. |
  | `MCP_GH_PAT_B` | Replace the secondary PAT in Actions and refresh both runner roles: it can be primary on B and reserve on A. Verify the account on each role. |
  | `CF_ANALYTICS_TOKEN` | Replace the Cloudflare Analytics read credential, redeploy the Worker and verify a fresh quota sample. If no separate credential was configured, deployment falls back to `CLOUDFLARE_API_TOKEN`; rotate the actual exposed token. |

- **Verify:** Check that the old credential no longer works where practical, run a harmless authorized call with the replacement, and review Events and issuer audit history. Do not assume secret removal erases past access.

## Token expired

- **Symptoms:** GitHub 401, disabled token status, or a failed token-expiry reminder.
- **Check:** Identify the failing identity using runner/admin diagnostics; distinguish expiry from 403, quota exhaustion, and missing permissions. The reminder uses GitHub workflow notifications.
- **Fix:** Replace the identified token as above. For an admin-managed PAT use **Keys → Replace token** if the saved account is known and unchanged. For an App check installation approval, key and user sign-in separately. Update `TOKEN_EXPIRY_DATES` for credentials tracked manually.
- **Verify:** Check the account and scope, then test a harmless call routed to that identity. An automatic fallback succeeding is not proof the replaced token works.
