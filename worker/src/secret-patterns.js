// Shapes. Each regex must match only characters that need no JSON escaping, except the PEM block, whose escaped
// newlines (\n) sit wholly inside the match.
export const PATTERNS = [
  // #153: GitHub App installation tokens are now stateless, ghs_<APPID>_<JWT> (~520 characters, dots, dashes and
  // underscores; GitHub changelog 2026-04-24 / 2026-10-02). GitHub's recommended pattern is ghs_[A-Za-z0-9.\-_]{36,};
  // ghu_ (user-to-server) is announced to follow, so it is covered too. Listed first so the whole token is replaced.
  // The end is a look-ahead, not \b: a JWT signature may end in "-" or "_".
  ["github-token", /\b(?:ghs|ghu)_[A-Za-z0-9._-]{36,}(?![A-Za-z0-9._-])/g],
  ["github-token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,255}\b/g],
  ["github-token", /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g],
  ["npm-token", /\bnpm_[A-Za-z0-9]{36,}\b/g],
  ["stripe-key", /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g],
  ["pgp-private-key", /-----BEGIN PGP PRIVATE KEY BLOCK-----[\s\S]{1,65536}?-----END PGP PRIVATE KEY BLOCK-----/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g],
  ["aws-key-id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["private-key", /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{1,20000}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g],
  ["slack-token", /\bxox[abposr]-[A-Za-z0-9-]{10,200}\b/g],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ["openai-style-key", /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{32,200}\b/g],
];
