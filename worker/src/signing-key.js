// No root is ever returned in status, errors, or runner configuration.
export function signingStatus(env = {}) {
  const mode = String(env.SIGNING_KEY_MODE || 'runner_key').trim().toLowerCase();
  const runner=typeof env.RUNNER_KEY==='string'?env.RUNNER_KEY.trim():'';
  if (mode === 'runner_key') return {mode,error:runner.length>=16?null:
    'Signing blocked: set RUNNER_KEY to at least 16 characters after trimming. Check the Worker and runner configuration.'};
  if (mode !== 'separate') return {mode:'invalid',error:'Set SIGNING_KEY_MODE to runner_key or separate.'};
  const key = env.MCP_SIGNING_KEY;
  const valid = typeof key === 'string' && key.trim().length >= 16 && key.trim() !== runner;
  return {mode,error:valid ? null : 'Signing blocked: set MCP_SIGNING_KEY to an independent Worker secret (at least 16 characters).'};
}
export function signingRoot(env = {}) {
  const {mode,error} = signingStatus(env);
  if (error) throw new Error(error);
  return (mode === 'separate' ? env.MCP_SIGNING_KEY : env.RUNNER_KEY).trim();
}
