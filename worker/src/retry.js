// Preserve the human-readable prefix; the last line is a JSON object.
export function retrySeconds(ms) {
  return Math.min(120, Math.max(1, Math.ceil(ms / 1000) || 1));
}
export function retryHeaders(seconds) {
  return seconds ? { 'retry-after': String(seconds) } : {};
}
export function retryText(text, seconds) {
  return seconds ? text + '\n' + JSON.stringify({ retry_after_s: seconds }) : text;
}
