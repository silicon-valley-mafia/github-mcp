import { effectOf } from '../worker/src/profiles.js';

// Bare numbers are commonly PR numbers, paths or source lines, not statuses.
export const ambiguousTransport = /\b(?:HTTP(?:\/\d(?:\.\d)?)?|GitHub API|status(?: code)?)(?:\s+|\s*[:=]\s*)(?:5\d\d|408)\b|https?:\/\/\S+: (?:5\d\d|408)\b|\b(?:5\d\d|408) (?:Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error|Request Timeout)\b|\bterminated\b|socket hang up|unexpected EOF|ECONNRESET|ECONNABORTED|\b(?:request|connection|operation|gateway|network|upstream|i\/o) (?:timed? ?out)\b|\(timeout\)|^timeout$|reset by peer|transport error|outcome_unknown/i;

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
    if ((response.status >= 500 && response.status < 600) || response.status === 408) {
      await response.body?.cancel?.();
      return unknownWrite(msg);
    }
    const reply = await decode(response);
    if (!reply || reply.id !== msg.id || (reply.error && reply.result) || (reply.jsonrpc && reply.jsonrpc !== '2.0')) return unknownWrite(msg);
    if (reply.error && Number.isInteger(reply.error.code) && typeof reply.error.message === 'string') {
      return reply.error.code === -32603 ? unknownWrite(msg) : reply;
    }
    if (!reply.result || typeof reply.result !== 'object' || Array.isArray(reply.result) ||
        (!response.ok && response.ok !== undefined && !reply.result.isError) ||
        (!Array.isArray(reply.result.content) && !reply.result.structuredContent)) return unknownWrite(msg);
    if (reply.result.isError && reply.result.content?.some(c => ambiguousTransport.test(c?.text || ''))) {
      return {...reply,result:{...reply.result,_meta:{...reply.result._meta,outcome_unknown:true},
        content:[...reply.result.content,...unknownWrite(msg).result.content]}};
    }
    return reply;
  } catch { return unknownWrite(msg); }
}
