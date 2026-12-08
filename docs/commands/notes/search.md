## When to use

Quick discovery across the allowed owners' repositories, issues, pull requests and code, returning short ids you can open with `fetch`. Made for clients with a "deep research" mode (search + fetch), but any client can use it.

## Example call

```json
// github
{ "tool": "search", "arguments": { "query": "token expiry repo:your-name/your-repo", "kinds": ["issues", "code"], "limit": 10 } }
```

## Example reply

```json
{ "results": [
  { "id": "your-name/your-repo#42", "title": "Token expiry reminder", "url": "https://github.com/your-name/your-repo/issues/42" },
  { "id": "your-name/your-repo:scripts/token-expiry-check.mjs", "title": "scripts/token-expiry-check.mjs", "url": "https://github.com/..." } ] }
```

## Limits and refusals

- Read-only; only owners this server allows (a `repo:` / `user:` / `org:` outside them is refused).
- GitHub's code search often finds nothing in private repositories - use [`grep_repo`](grep_repo.md) there.
- `limit` 1-50.

## Related

[`fetch`](fetch.md), [`grep_repo`](grep_repo.md), [`search_code`](search_code.md), [`search_issues`](search_issues.md)
