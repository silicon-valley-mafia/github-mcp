## When to use

GitHub's "Use this template": a new repository with the template's files (and optionally all branches) instead of an empty one.

## Example call

```json
// github
{ "tool": "create_repository_from_template", "arguments": { "template_owner": "your-name", "template_repo": "starter", "name": "new-project", "private": true } }
```

## Example reply

```json
{ "full_name": "your-name/new-project", "url": "https://github.com/your-name/new-project", "private": true, "default_branch": "main", "template": "your-name/starter" }
```

## Limits and refusals

- The template must be marked as a template and readable by the token; `owner` (default: the template owner) must be allowed.
- `private` defaults to true.
- GitHub fills the repository a few seconds after the reply - wait before reading files.

## Related

[`create_repository`](create_repository.md), [`fork_repository`](fork_repository.md), [`update_repository`](update_repository.md)
