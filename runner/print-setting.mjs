// custom GitHub MCP - print one runner setting for run.sh, parsed by the SAME rules as the runner and the admin page
// (worker/src/runner-settings.js). Usage: node runner/print-setting.mjs MAX_MINUTES  ->  prints the number.
// An invalid value prints the default and a warning on stderr (visible in the public log; values are not secret).
import { parseRunnerSetting } from "../worker/src/runner-settings.js";

const name = process.argv[2];
const p = parseRunnerSetting(name, process.env[name]);
if (p.error) console.error(`setting ${p.error}`);
if (p.value === undefined) process.exit(2);
console.log(p.value === Infinity ? "off" : String(p.value));
