// Proof tooling only. Validate JSON once, then locate value spans in the
// original text: re-stringifying would hide whitespace, escapes and 1.0 vs 1.
const encoder = new TextEncoder();
async function sha(text) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

// Called only on validated JSON objects. Skip nested values without recursion.
function members(text) {
  let i = 0;
  const skip = () => { while (/\s/.test(text[i] ?? '')) i++; };
  function string() {
    i++;
    while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i++;
  }
  skip();
  if (text[i++] !== '{') throw new TypeError('Expected object');
  const result = new Map();
  skip();
  while (text[i] !== '}') {
    const key = i;
    string();
    const name = JSON.parse(text.slice(key, i));
    if (result.has(name)) throw new TypeError('Ambiguous duplicate member');
    skip(); i++; skip(); // colon
    const start = i;
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (!depth && (c === ',' || c === '}')) break;
      if (c === '"') { string(); continue; }
      if (c === '[' || c === '{') depth++;
      if (c === ']' || c === '}') depth--;
      i++;
    }
    result.set(name, text.slice(start, i).trimEnd());
    if (text[i] === ',') { i++; skip(); }
  }
  return result;
}

export async function policyDigests(text, knownIds = []) {
  if (typeof text !== 'string') throw new TypeError('Expected profiles text');
  JSON.parse(text);
  const rows = members(members(text).get('connections') ?? 'null');
  const ids = [...new Set([...rows.keys(), ...knownIds])];
  const entries = await Promise.all(ids.map(async id => [id, rows.has(id)
    ? { stored: true, sha256: await sha(rows.get(id)) }
    : { stored: false, sha256: null }]));
  return { sha256: await sha(text), connections: Object.fromEntries(entries) };
}
