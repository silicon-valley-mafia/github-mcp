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
  { "id": "your-name/your-repo:scripts/token-expiry-check.mjs", "title": "your-name/your-repo: scripts/token-expiry-check.mjs", "url": "https://github.com/..." } ] }
```

Results of the kinds are interleaved (repository ids `owner/repo`, issue / PR ids `owner/repo#N`, code ids `owner/repo:path`). When one kind fails, the others still come back and the reply also has `errors: { kind: message }`.

## Limits and refusals

- Read-only; only owners this server allows (a `repo:` / `user:` / `org:` outside them is refused). A query without such a scope gets `user:<owner>` for every allowed owner added.
- `query` 1-256 characters (GitHub's search limit). A query with `is:issue` / `is:pr` searches issues only.
- `kinds`: any of `repos`, `issues`, `prs`, `code` (default all). `limit` 1-50 (default 20).
- A `repo:` that does not exist: `repository your-name/x (in repo:) not found, or this token cannot see it; nothing searched`. When every kind fails: `search failed: ...`.
- GitHub's code search often finds nothing in private repositories - use [`grep_repo`](grep_repo.md) there.

## Related

[`fetch`](fetch.md), [`grep_repo`](grep_repo.md), [`search_code`](search_code.md), [`search_issues`](search_issues.md)
