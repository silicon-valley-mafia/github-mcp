// Preserve the human-readable prefix; the last line is a JSON object.
export function retrySeconds(ms) {
  return Math.min(120, Math.max(1, Math.ceil(ms / 1000) || 1));
}
// A mark gives us a running countdown. Otherwise reuse the last observed
// dispatch-to-registration duration for this role for up to one hour.
export function wakeRetry(mark, sample, now) {
  if (mark) return retrySeconds(mark + 60000 - now);
  return sample && now >= sample.at && now - sample.at < 3600000 ? retrySeconds(sample.ms) : 30;
}
export function retryHeaders(seconds) {
  return seconds ? { 'retry-after': String(seconds) } : {};
}
export function retryText(text, seconds) {
  return seconds ? text + '\n' + JSON.stringify({ retry_after_s: seconds }) : text;
}
