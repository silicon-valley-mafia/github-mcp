// Shared by API ref creation and git_push. Never accept a third branch's
// contents merely because the server advertises that branch.
export async function matchingRefBase(defaultTip, findMergeBase, matches) {
  if (!defaultTip) return null;
  if (await matches(defaultTip)) return defaultTip;
  const common = await findMergeBase(defaultTip);
  if (!common || common === defaultTip) return null;
  return await matches(common) ? common : null;
}
