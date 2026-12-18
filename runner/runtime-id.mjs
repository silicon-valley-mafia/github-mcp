// custom GitHub MCP - runtime id (platform P2): one name for "this start of the server", wherever it runs.
//   on GitHub Actions (GITHUB_ACTIONS=true and a numeric GITHUB_RUN_ID): { id: <GITHUB_RUN_ID, byte for byte>, kind: "actions" }
//   anywhere else (a PC, a container: runner/local.mjs):                 { id: "local-<12 hex>", kind: "local" }
// The local id is random, made once per process and kept for its whole life: two starts on the same machine never
// share it, and it says nothing about the machine, the user or a token. It is NOT a secret and not a credential.
// Additive: nothing that exists today (mode "local", conn "local", run_id) is changed by this module.
import crypto from "node:crypto";

export const LOCAL_ID = /^local-[0-9a-f]{12}$/;

// A source of runtime ids with its own per-boot id (tests make their own; the server uses the shared one below).
export function makeRuntimeId({ random = (n) => crypto.randomBytes(n) } = {}) {
  let boot = null;
  return function runtimeId(env = process.env) {
    const run = env && typeof env.GITHUB_RUN_ID === "string" ? env.GITHUB_RUN_ID : "";
    if (env && env.GITHUB_ACTIONS === "true" && /^[0-9]{1,20}$/.test(run)) return { id: run, kind: "actions" };
    if (boot === null) boot = `local-${Buffer.from(random(6)).toString("hex").slice(0, 12).padStart(12, "0")}`;
    return { id: boot, kind: "local" };
  };
}

// The process-wide one: every caller in this process sees the same local id.
export const runtimeId = makeRuntimeId();
