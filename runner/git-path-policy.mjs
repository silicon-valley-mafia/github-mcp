// Treat Windows short names, trailing spaces/dots, NTFS streams and HFS
// ignorable characters like the underlying Git metadata directory.
export function hasGitMetadata(value) {
  if (typeof value !== 'string') return false;
  return value.split(/[\\/]/).some(part => {
    const name=part.split(':',1)[0].replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g,'').replace(/[ .]+$/,'');
    return /^(?:\.git|git~1)$/i.test(name);
  });
}
