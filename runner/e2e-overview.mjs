// The depth-2 outline is a sorted prefix of files AND folders. On 25e42831
// runner/test/ was entry 143, beyond the default 100. Request the supported
// maximum for this self-check without changing the product's default budget.
export function selfOverviewArgs(owner, repo, ref) {
  return { owner, repo, ref, depth: 2, max_entries: 300, readme_chars: 200 };
}
