import { effectOf } from '../worker/src/profiles.js';

export function isMutation(msg) {
  if (msg?.method !== 'tools/call') return false;
  try { return effectOf(msg.params.name, msg.params.arguments || {}) !== 'read'; }
  catch { return true; }
}
export function unknownWrite(msg) {
  return {jsonrpc:'2.0', id:msg.id, result:{isError:true, _meta:{outcome_unknown:true},
    content:[{type:'text',text:'OUTCOME_UNKNOWN: the write was dispatched but no reliable reply arrived. Verify the destination before retrying.'}]}};
}

// Resolve credentials, validate and initialize BEFORE entering this boundary.
// A dropped body is as ambiguous as a failed transport after dispatch.
export async function dispatched(msg, send, decode) {
  if (!isMutation(msg)) return decode(await send());
  try {
    const response = await send();
    if (response.status >= 500 || response.status === 408) {
      await response.body?.cancel?.();
      return unknownWrite(msg);
    }
    const reply = await decode(response);
    if (!reply || (reply.id !== undefined && reply.id !== msg.id)) return unknownWrite(msg);
    if (reply.error && Number.isInteger(reply.error.code) && typeof reply.error.message === 'string') return reply;
    if (!reply.result || typeof reply.result !== 'object' || Array.isArray(reply.result) ||
        (!response.ok && response.ok !== undefined && !reply.result.isError) ||
        (!Array.isArray(reply.result.content) && !reply.result.structuredContent && !reply.result.isError && !('ok' in reply.result))) return unknownWrite(msg);
    return reply;
  } catch { return unknownWrite(msg); }
}
